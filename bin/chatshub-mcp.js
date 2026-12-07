#!/usr/bin/env node
'use strict';

const readline = require('node:readline');

const BASE_URL = (process.env.CHATSHUB_API_URL || 'http://127.0.0.1:6132').replace(/\/+$/, '');
const TOKEN = process.env.CHATSHUB_API_TOKEN || '';

async function forward(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
    return;
  }
  const hasId = req.id !== undefined && req.id !== null;
  try {
    const res = await fetch(`${BASE_URL}/api/v2/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
      },
      body: trimmed,
    });
    const text = await res.text();
    if (hasId) {
      if (res.ok) process.stdout.write(`${text}\n`);
      else process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: `HTTP ${res.status}: ${text.slice(0, 200)}` } })}\n`);
    }
  } catch (err) {
    if (hasId) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: err?.message || 'ChatsHub service unavailable' } })}\n`);
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => { void forward(line); });
