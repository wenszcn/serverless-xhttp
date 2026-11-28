const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// ================= 基础配置环境变量 =================
const UUID = process.env.UUID || 'de04add9-5c68-8bab-950c-08cd5320df18'; // 强烈建议通过环境变量覆盖
const PORT = parseInt(process.env.PORT, 10) || 3000;
const SUB_PATH = process.env.SUB_PATH || 'sub';
const XHTTP_PATH = process.env.XHTTP_PATH || `/${UUID}`;
const DOMAIN = process.env.DOMAIN || ''; // 若未用 Argo 且有直连反代域名时填写
const NAME = process.env.NAME || 'Node-XHTTP';

// ================= Argo 隧道与 CDN 配置 =================
const ARGO_DOMAIN = process.env.ARGO_DOMAIN || ''; // 固定隧道域名；留空则自动拉起临时隧道
const ARGO_AUTH = process.env.ARGO_AUTH || '';     // 隧道 Token (eyJh...) 或 JSON 凭证
const ARGO_PORT = parseInt(process.env.ARGO_PORT, 10) || PORT;
const FILE_PATH = process.env.FILE_PATH || '/tmp'; // 存放 cloudflared 二进制与配置的目录
const CFIP = process.env.CFIP || 'www.visa.com.tw'; // 优选 IP 或域名（若希望直连隧道域名，设为与 ARGO_DOMAIN 相同即可）
const CFPORT = process.env.CFPORT || '443';         // CDN 节点端口

let currentArgoDomain = ARGO_DOMAIN;
let serverIP = '127.0.0.1';

// 预解析 UUID 为 16 字节 Buffer，用于快速校验 VLESS 请求头
const uuidBytes = Buffer.from(UUID.replace(/-/g, ''), 'hex');
if (uuidBytes.length !== 16) {
  console.error('Invalid UUID format. Exiting...');
  process.exit(1);
}

// 确保存储目录存在
if (!fs.existsSync(FILE_PATH)) {
  fs.mkdirSync(FILE_PATH, { recursive: true });
}
const cloudflaredPath = path.join(FILE_PATH, 'cloudflared');

// 获取本机公网 IP（仅在未启用 Argo 且未指定 DOMAIN 时作为订阅兜底地址）
function fetchPublicIP() {
  https.get('https://api.ipify.org', (res) => {
    let data = '';
    res.on('data', (chunk) => (data += chunk));
    res.on('end', () => {
      if (data && data.trim().length <= 45) {
        serverIP = data.trim();
      }
    });
  }).on('error', () => {});
}

// ================= Argo 隧道下载与管理 =================
function downloadCloudflared() {
  return new Promise((resolve, reject) => {
    if (fs.existsSync(cloudflaredPath)) {
      try {
        fs.chmodSync(cloudflaredPath, 0o755);
        return resolve();
      } catch (e) {
        fs.unlinkSync(cloudflaredPath);
      }
    }

    const arch = os.arch();
    const archMap = {
      x64: 'amd64',
      amd64: 'amd64',
      arm64: 'arm64',
      aarch64: 'arm64',
    };
    const cfArch = archMap[arch];
    if (!cfArch) {
      return reject(new Error(`Unsupported CPU architecture: ${arch}`));
    }

    const downloadUrl = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cfArch}`;
    console.log(`[Argo] Downloading cloudflared (${cfArch})...`);

    const download = (url) => {
      https.get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return download(res.headers.location);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
        }
        const fileStream = fs.createWriteStream(cloudflaredPath);
        res.pipe(fileStream);
        fileStream.on('finish', () => {
          fileStream.close(() => {
            fs.chmodSync(cloudflaredPath, 0o755);
            console.log('[Argo] cloudflared ready.');
            resolve();
          });
        });
      }).on('error', (err) => {
        fs.unlink(cloudflaredPath, () => {});
        reject(err);
      });
    };

    download(downloadUrl);
  });
}

function setupJsonTunnel() {
  const jsonPath = path.join(FILE_PATH, 'tunnel.json');
  const ymlPath = path.join(FILE_PATH, 'tunnel.yml');
  fs.writeFileSync(jsonPath, ARGO_AUTH);

  const parsed = JSON.parse(ARGO_AUTH);
  const tunnelId = parsed.TunnelID;
  const ymlContent = `tunnel: ${tunnelId}
credentials-file: ${jsonPath}
protocol: http2

ingress:
  - hostname: ${ARGO_DOMAIN}
    service: http://127.0.0.1:${ARGO_PORT}
    originRequest:
      noTLSVerify: true
  - service: http_status:404
`;
  fs.writeFileSync(ymlPath, ymlContent);
  return ymlPath;
}

async function startArgoTunnel() {
  try {
    await downloadCloudflared();

    let args = [];
    if (ARGO_AUTH && ARGO_DOMAIN) {
      if (ARGO_AUTH.trim().startsWith('{')) {
        const ymlPath = setupJsonTunnel();
        args = ['tunnel', '--edge-ip-version', 'auto', '--config', ymlPath, 'run'];
        console.log(`[Argo] Starting Named Tunnel (JSON) -> ${ARGO_DOMAIN}`);
      } else {
        args = [
          'tunnel', '--no-autoupdate', '--edge-ip-version', 'auto',
          '--protocol', 'http2', 'run', '--token', ARGO_AUTH.trim()
        ];
        console.log(`[Argo] Starting Named Tunnel (Token) -> ${ARGO_DOMAIN}`);
      }
    } else {
      args = [
        'tunnel', '--no-autoupdate', '--edge-ip-version', 'auto',
        '--protocol', 'http2', '--url', `http://127.0.0.1:${ARGO_PORT}`
      ];
      console.log('[Argo] Starting Quick Tunnel (trycloudflare)...');
    }

    const argoProcess = spawn(cloudflaredPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const handleOutput = (data) => {
      const text = data.toString();
      if (!ARGO_DOMAIN) {
        const match = text.match(/https:\/\/([a-zA-Z0-9-]+\.trycloudflare\.com)/);
        if (match && match[1] && currentArgoDomain !== match[1]) {
          currentArgoDomain = match[1];
          console.log(`[Argo] Quick Tunnel Domain: https://${currentArgoDomain}`);
        }
      }
    };

    argoProcess.stdout.on('data', handleOutput);
    argoProcess.stderr.on('data', handleOutput);

    argoProcess.on('exit', (code) => {
      console.error(`[Argo] Process exited (code ${code}), restarting in 5s...`);
      setTimeout(startArgoTunnel, 5000);
    });
  } catch (err) {
    console.error('[Argo] Error:', err.message);
  }
}

// ================= VLESS 协议解析与 XHTTP 会话管理 =================
// 会话映射表: sessionId -> { remoteSocket, downlinkSocket, headerParsed, nextSeq, pendingChunks, lastActive }
const sessions = new Map();

// 定时清理超时僵死会话（防止内存泄漏）
setInterval(() => {
  const now = Date.now();
  for (const [sid, session] of sessions.entries()) {
    if (now - session.lastActive > 120000) {
      cleanupSession(sid);
    }
  }
}, 30000);

function cleanupSession(sid) {
  const session = sessions.get(sid);
  if (!session) return;
  sessions.delete(sid);
  try {
    if (session.remoteSocket && !session.remoteSocket.destroyed) {
      session.remoteSocket.destroy();
    }
  } catch (_) {}
  try {
    if (session.downlinkSocket && !session.downlinkSocket.destroyed) {
      session.downlinkSocket.end();
    }
  } catch (_) {}
}

// 解析 VLESS 请求头并建立到目标地址的 TCP 连接
function parseVlessAndConnect(buffer, session, sid) {
  if (buffer.length < 24) return false;

  const version = buffer[0];
  if (version !== 0) {
    cleanupSession(sid);
    return false;
  }

  // 校验 16 字节 UUID
  if (!buffer.subarray(1, 17).equals(uuidBytes)) {
    cleanupSession(sid);
    return false;
  }

  const addonLength = buffer[17];
  let offset = 18 + addonLength;
  if (buffer.length < offset + 4) return false;

  const command = buffer[offset]; // 1 = TCP
  if (command !== 1) {
    cleanupSession(sid);
    return false;
  }
  offset += 1;

  const targetPort = buffer.readUInt16BE(offset);
  offset += 2;

  const addressType = buffer[offset];
  offset += 1;

  let targetHost = '';
  if (addressType === 1) {
    // IPv4
    if (buffer.length < offset + 4) return false;
    targetHost = `${buffer[offset]}.${buffer[offset + 1]}.${buffer[offset + 2]}.${buffer[offset + 3]}`;
    offset += 4;
  } else if (addressType === 2) {
    // 域名
    const domainLen = buffer[offset];
    offset += 1;
    if (buffer.length < offset + domainLen) return false;
    targetHost = buffer.subarray(offset, offset + domainLen).toString('utf8');
    offset += domainLen;
  } else if (addressType === 3) {
    // IPv6
    if (buffer.length < offset + 16) return false;
    const parts = [];
    for (let i = 0; i < 16; i += 2) {
      parts.push(buffer.readUInt16BE(offset + i).toString(16));
    }
    targetHost = parts.join(':');
    offset += 16;
  } else {
    cleanupSession(sid);
    return false;
  }

  const initialPayload = buffer.subarray(offset);
  session.headerParsed = true;

  const remoteSocket = net.connect(targetPort, targetHost, () => {
    if (initialPayload.length > 0) {
      remoteSocket.write(initialPayload);
    }
  });

  session.remoteSocket = remoteSocket;
  let vlessResponseSent = false;

  remoteSocket.on('data', (chunk) => {
    session.lastActive = Date.now();
    if (!session.downlinkSocket || session.downlinkSocket.destroyed) {
      session.downlinkBuffer.push(chunk);
      return;
    }
    if (!vlessResponseSent) {
      vlessResponseSent = true;
      // VLESS 响应头: [version(0x00), addonLen(0x00)]
      session.downlinkSocket.write(Buffer.concat([Buffer.from([0x00, 0x00]), chunk]));
    } else {
      session.downlinkSocket.write(chunk);
    }
  });

  remoteSocket.on('end', () => cleanupSession(sid));
  remoteSocket.on('error', () => cleanupSession(sid));

  return true;
}

// 按 seq 序号顺序处理上行分片
function processOrderedPayload(session, sid, data) {
  session.lastActive = Date.now();
  if (!session.headerParsed) {
    session.headerBuffer = Buffer.concat([session.headerBuffer, data]);
    parseVlessAndConnect(session.headerBuffer, session, sid);
  } else if (session.remoteSocket && !session.remoteSocket.destroyed) {
    session.remoteSocket.write(data);
  }
}

// ================= HTTP 主服务 =================
const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // 1. 订阅接口 (/${SUB_PATH})
  if (pathname === `/${SUB_PATH}`) {
    const activeHost = currentArgoDomain || DOMAIN;
    const serverAddr = currentArgoDomain ? CFIP : (DOMAIN || serverIP);
    const serverPort = currentArgoDomain ? CFPORT : (DOMAIN ? '443' : PORT);
    const security = (currentArgoDomain || DOMAIN) ? 'tls' : 'none';
    const sniParam = activeHost ? `&sni=${encodeURIComponent(activeHost)}&host=${encodeURIComponent(activeHost)}` : '';
    const nodeName = encodeURIComponent(`${NAME}-xhttp`);

    const vlessURL = `vless://${UUID}@${serverAddr}:${serverPort}?encryption=none&security=${security}${sniParam}&type=xhttp&path=${encodeURIComponent(XHTTP_PATH)}&mode=auto#${nodeName}`;
    const base64Sub = Buffer.from(vlessURL).toString('base64');

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(base64Sub + '\n');
    return;
  }

  // 2. XHTTP 代理路由（支持 stream-up 与 packet-up 模式）
  const normalizedBase = XHTTP_PATH.endsWith('/') ? XHTTP_PATH.slice(0, -1) : XHTTP_PATH;
  if (pathname === normalizedBase || pathname.startsWith(`${normalizedBase}/`)) {
    const restPath = pathname.slice(normalizedBase.length).replace(/^\/+/, '');
    const parts = restPath ? restPath.split('/') : [];
    const sid = parts[0] || parsedUrl.searchParams.get('session') || 'default';
    const seqStr = parts[1] !== undefined ? parts[1] : parsedUrl.searchParams.get('seq');

    let session = sessions.get(sid);
    if (!session) {
      session = {
        remoteSocket: null,
        downlinkSocket: null,
        downlinkBuffer: [],
        headerParsed: false,
        headerBuffer: Buffer.alloc(0),
        nextSeq: 0,
        pendingChunks: new Map(),
        lastActive: Date.now(),
      };
      sessions.set(sid, session);
    }
    session.lastActive = Date.now();

    // GET 请求：建立下行流（HTTP Hijacking 直写原始响应流，避免分块缓冲延迟）
    if (req.method === 'GET') {
      const socket = res.socket;
      if (!socket || socket.destroyed) {
        cleanupSession(sid);
        return;
      }

      socket.write(
        'HTTP/1.1 200 OK\r\n' +
        'Content-Type: application/octet-stream\r\n' +
        'Cache-Control: no-store, no-cache\r\n' +
        'X-Accel-Buffering: no\r\n' +
        'Connection: close\r\n\r\n'
      );

      session.downlinkSocket = socket;

      // 冲刷下行连接就绪前积压的数据
      if (session.downlinkBuffer.length > 0) {
        const queued = Buffer.concat(session.downlinkBuffer);
        session.downlinkBuffer = [];
        socket.write(Buffer.concat([Buffer.from([0x00, 0x00]), queued]));
      }

      socket.on('close', () => cleanupSession(sid));
      socket.on('error', () => cleanupSession(sid));
      return;
    }

    // POST 请求：接收上行数据（支持带 seq 的 packet-up 和无 seq 的 stream-up）
    if (req.method === 'POST') {
      if (seqStr !== null && seqStr !== undefined && seqStr !== '') {
        const seq = parseInt(seqStr, 10);
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks);
          if (seq === session.nextSeq) {
            processOrderedPayload(session, sid, body);
            session.nextSeq++;
            while (session.pendingChunks.has(session.nextSeq)) {
              const nextBody = session.pendingChunks.get(session.nextSeq);
              session.pendingChunks.delete(session.nextSeq);
              processOrderedPayload(session, sid, nextBody);
              session.nextSeq++;
            }
          } else if (seq > session.nextSeq) {
            session.pendingChunks.set(seq, body);
          }
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end();
        });
        req.on('error', () => cleanupSession(sid));
      } else {
        // stream-up 连续流模式（同时处理单向流或双向流）
        req.on('data', (chunk) => {
          processOrderedPayload(session, sid, chunk);
        });
        req.on('end', () => {
          if (!res.headersSent) {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end();
          }
        });
        req.on('error', () => cleanupSession(sid));
      }
      return;
    }
  }

  // 3. 默认根路径伪装页面
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!DOCTYPE html><html><head><title>Welcome</title></head><body><h1>Service is running.</h1></body></html>');
});

server.listen(PORT, () => {
  console.log(`[Server] Listening on port ${PORT}`);
  console.log(`[Server] XHTTP Path: ${XHTTP_PATH}`);
  console.log(`[Server] Sub Path: /${SUB_PATH}`);
  fetchPublicIP();
  startArgoTunnel();
});
