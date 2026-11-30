#!/usr/bin/env node
'use strict';
// Token throughput calculator: node tools/token-capacity.js [tokens/min] [tokens/request] [avg latency ms]
const tpm = Number(process.argv[2] || 100000000);
const perReq = Number(process.argv[3] || 11000);
const latency = Number(process.argv[4] || 700);
const rps = tpm / 60 / perReq;
const concurrency = rps * (latency / 1000);
console.log(JSON.stringify({
  tokensPerMinute: tpm,
  tokensPerDay: tpm * 60 * 24,
  tokensPerWeek: tpm * 60 * 24 * 7,
  avgTokensPerRequest: perReq,
  requestsPerMinute: Math.round(rps * 60),
  requestsPerSecond: Math.round(rps * 100) / 100,
  concurrentRequestsNeeded: Math.ceil(concurrency),
  approxPayloadMBps: Math.round(tpm * 4 / 60 / 1e6 * 10) / 10,
  note: 'Assumes ~4 bytes/token of wire payload. Real requests have JSON overhead. Upstream provider quota, not the router, is usually the limit.',
}, null, 2));
