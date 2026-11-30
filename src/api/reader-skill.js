'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isIP } = require('node:net');

const name = 'chatshub-reader';
const DEFAULT_API_PORT = 6132;
const baseLine = /^默认本机地址：`http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}`。$/m;

function apiConnectionInfo(host, port) {
  host = typeof host === 'string' && isIP(host) ? host : '127.0.0.1';
  port = Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_API_PORT;
  // Specific interface addresses also have an IPv4 loopback listener. V2
  // always targets the loopback endpoint, never a wildcard or LAN authority.
  const localHost = host === '::' || host === '::1' ? '[::1]' : '127.0.0.1';
  return { listenAddress: `${host.includes(':') ? `[${host}]` : host}:${port}`, baseUrl: `http://${localHost}:${port}` };
}

function loadReaderSkill(root = path.join(__dirname, '../..')) {
  const directory = path.join(root, 'skill', name);
  const markdown = fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8');
  const frontmatter = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  const version = frontmatter?.match(/^  version: "(\d+\.\d+\.\d+)"\r?$/m)?.[1];
  if (!version || !frontmatter.split(/\r?\n/).includes(`name: ${name}`) || !baseLine.test(markdown)) {
    throw new Error('ChatsHub Reader 的 Skill 元数据无效');
  }
  return renderReaderSkill({ manifest: { name, version }, markdown });
}

function renderReaderSkill(template, host, port) {
  const { baseUrl } = apiConnectionInfo(host, port);
  const markdown = template.markdown.replace(baseLine, `默认本机地址：\`${baseUrl}\`。`);
  const contentHash = createHash('sha256').update(markdown, 'utf8').digest('hex');
  return { baseUrl, manifest: { name: template.manifest.name, version: template.manifest.version, contentHash }, markdown };
}

module.exports = { loadReaderSkill, renderReaderSkill, apiConnectionInfo, DEFAULT_API_PORT };
