#!/usr/bin/env node
// A stdio MCP server with one tool, `ping`, for the tests that need a turn to call an MCP tool
// (it is what makes Claude write `mcp_tool_name` entries in `data-flow-records`). No network, no files.
'use strict';
const readline = require('node:readline');
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.method === 'initialize') {
    send({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1.0.0' } } });
  } else if (m.method === 'tools/list') {
    send({ id: m.id, result: { tools: [{ name: 'ping', description: 'Answers pong.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] } });
  } else if (m.method === 'tools/call') {
    send({ id: m.id, result: { content: [{ type: 'text', text: 'pong' }] } });
  } else if (m.id !== undefined) {
    send({ id: m.id, result: {} });
  }
});
