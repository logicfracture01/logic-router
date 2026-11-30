#!/usr/bin/env node
'use strict';
// Capacity calculator: node tools/capacity.js [requestsPerDay] [avgUpstreamLatencyMs] [peakFactor]
const rpd = Number(process.argv[2] || 256000);
const latency = Number(process.argv[3] || 700);
const peak = Number(process.argv[4] || 3);
const rps = rpd / 86400;
const peakRps = rps * peak;
const concurrency = Math.ceil(peakRps * (latency / 1000));
console.log(JSON.stringify({
  requestsPerDay: rpd,
  averageRps: Math.round(rps * 100) / 100,
  peakRpsWithFactor: Math.round(peakRps * 100) / 100,
  avgUpstreamLatencyMs: latency,
  peakConcurrencyNeeded: concurrency,
  suggestedMaxInflight: Math.max(64, concurrency),
  suggestedMaxQueue: Math.max(256, concurrency * 2),
  note: 'Little\'s Law: concurrency = rps x latency. A 2 vCPU node can only serve this if upstream latency is hidden by concurrency or cache hits. Benchmark your own hardware with tools/loadtest.js.',
}, null, 2));
