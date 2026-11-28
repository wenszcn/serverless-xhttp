#!/usr/bin/env node
const os = require('os');
const fs = require('fs');
const net = require('net');
const dns = require('dns');
const http = require('http');
const axios = require('axios');
const { Buffer } = require('buffer');
const { exec } = require('child_process');

// 环境变量
const UUID = process.env.UUID || 'a2056d0d-c98e-4aeb-9aab-37f64edd5710'; // 使用哪吒v1，在不同的平台部署需修改UUID，否则会覆盖
const NEZHA_SERVER = process.env.NEZHA_SERVER || '';       // 哪吒v1填写形式：nz.abc.com:8008   哪吒v0填写形式：nz.abc.com
const NEZHA_PORT = process.env.NEZHA_PORT || '';           // 哪吒v1没有此变量，v0的agent端口为{443,8443,2096,2087,2083,2053}其中之一时开启tls
const NEZHA_KEY = process.env.NEZHA_KEY || '';             // v1的NZ_CLIENT_SECRET或v0的agent端口
const AUTO_ACCESS = process.env.AUTO_ACCESS || false;      // 是否开启自动访问保活,false为关闭,true为开启
const XPATH = process.env.XPATH || UUID.slice(0, 8);       // xhttp路径,自动获取uuid前8位
const SUB_PATH = process.env.SUB_PATH || 'sub';            // 节点订阅路径
const DOMAIN = process.env.DOMAIN || '';                   // 域名或ip,留空将自动获取服务器ip
const NAME = process.env.NAME || '';                       // 节点名称
const PORT = process.env.PORT || 3000;                     // http服务

// Argo 隧道环境变量
const ARGO_ENABLE = process.env.ARGO_ENABLE || false;      // 是否开启Argo隧道 (填 'true' 开启临时隧道，或直接填 ARGO_AUTH 自动开启固定隧道)
const ARGO_AUTH = process.env.ARGO_AUTH || '';             // Cloudflare Tunnel Token (留空则使用临时隧道 *.trycloudflare.com)
let ARGO_DOMAIN = process.env.ARGO_DOMAIN || DOMAIN;       // Argo 固定域名 (使用临时隧道时留空自动获取)

// 核心配置
const SETTINGS = {
  ['UUID']: UUID,
  ['LOG_LEVEL']: process.env.LOG_LEVEL || 'none', // 日志级别,调试使用,none,info,debug,warn,error
  ['BUFFER_SIZE']: '8192',                        // 缓冲区大小
  ['XPATH']: `%2F${XPATH}`,                       // xhttp路径
  ['MAX_BUFFERED_POSTS']: 50,                     // 最大缓存POST请求数
  ['MAX_POST_SIZE']: 2000000,                     // 每个POST最大字节数到2MB
  ['SESSION_TIMEOUT']: 30000,                     // 会话超时时间(30秒)
  ['CHUNK_SIZE']: 64 * 1024,                      // 64KB 的数据块大小，更高效
  ['TCP_NODELAY']: true,                          // 启用 TCP_NODELAY
  ['TCP_KEEPALIVE']: true,                        // 启用 TCP keepalive
  ['SESSION_CLEANUP_INTERVAL']: 60000,            // 会话清理间隔(60秒)
  ['MAX_SESSION_AGE']: 300000,                    // 最大会话存活时间(5分钟)
  ['CONNECTION_POOL_SIZE']: 100,                  // 连接池大小
  ['WRITE_BUFFER_SIZE']: 64 * 1024,               // 写缓冲区大小
  ['READ_BUFFER_SIZE']: 64 * 1024,                // 读缓冲区大小
  ['BATCH_PROCESS_SIZE']: 10,                     // 批处理大小
  ['ENABLE_COMPRESSION']: false,                  // 禁用压缩以提升速度
};

// 自定义DNS解析器
const customDnsResolver = {
  servers: ['1.1.1.1', '8.8.8.8'],
  currentServerIndex: 0,
  async resolve(hostname) {
    const servers = this.servers;
    let lastError;
    for (let i = 0; i < servers.length; i++) {
      const serverIndex = (this.currentServerIndex + i) % servers.length;
      const server = servers[serverIndex];
      try {
        log('debug', `Resolving ${hostname} using DNS server: ${server}`);
        const result = await this.resolveWithServer(hostname, server);
        this.currentServerIndex = (serverIndex + 1) % servers.length;
        log('debug', `Resolved ${hostname} to ${result} using ${server}`);
        return result;
      } catch (err) {
        lastError = err;
        log('warn', `DNS resolution failed with ${server}: ${err.message}`);
      }
    }
    throw new Error(`All DNS servers failed. Last error: ${lastError?.message}`);
  },
  async resolveWithServer(hostname, server) {
    return new Promise((resolve, reject) => {
      const originalServers = dns.getServers();
      dns.setServers([server]);
      dns.resolve4(hostname, (err, addresses) => {
        dns.setServers(originalServers);
        if (err) {
          reject(err);
        } else if (addresses && addresses.length > 0) {
          resolve(addresses[0]);
        } else {
          reject(new Error('No addresses found'));
        }
      });
    });
  }
};

// 设置默认DNS解析器
dns.setDefaultResultOrder('ipv4first');
dns.setServers(['1.1.1.1', '8.8.8.8']);

function validate_uuid(left, right) {
  for (let i = 0; i < 16; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function concat_typed_arrays(first, ...args) {
  if (!args || args.length < 1) return first;
  let len = first.length;
  for (let a of args) len += a.length;
  const r = new first.constructor(len);
  r.set(first, 0);
  len = first.length;
  for (let a of args) {
    r.set(a, len);
    len += a.length;
  }
  return r;
}

// 扩展日志函数
function log(type, ...args) {
  if (SETTINGS.LOG_LEVEL === 'none') return;
  const levels = { 'debug': 0, 'info': 1, 'warn': 2, 'error': 3 };
  const colors = {
    'debug': '\x1b[36m',
    'info': '\x1b[32m',
    'warn': '\x1b[33m',
    'error': '\x1b[31m',
    'reset': '\x1b[0m'
  };
  const configLevel = levels[SETTINGS.LOG_LEVEL] || 1;
  const messageLevel = levels[type] || 0;
  if (messageLevel >= configLevel) {
    const time = new Date().toISOString();
    const color = colors[type] || colors.reset;
    console.log(`${color}[${time}] [${type}]`, ...args, colors.reset);
  }
}

// ---------------------------------------------------------
// 哪吒探针下载与运行
// ---------------------------------------------------------
const getDownloadUrl = () => {
  const arch = os.arch();
  if (arch === 'arm' || arch === 'arm64' || arch === 'aarch64') {
    return !NEZHA_PORT ? 'https://arm64.ssss.nyc.mn/v1' : 'https://arm64.ssss.nyc.mn/agent';
  } else {
    return !NEZHA_PORT ? 'https://amd64.ssss.nyc.mn/v1' : 'https://amd64.ssss.nyc.mn/agent';
  }
};

const downloadFile = async () => {
  if (!NEZHA_KEY) return;
  try {
    const url = getDownloadUrl();
    const response = await axios({ method: 'get', url: url, responseType: 'stream' });
    const writer = fs.createWriteStream('npm');
    response.data.pipe(writer);
    return new Promise((resolve, reject) => {
      writer.on('finish', () => {
        console.log('npm download successfully');
        exec('chmod +x npm', (err) => {
          if (err) reject(err);
          resolve();
        });
      });
      writer.on('error', reject);
    });
  } catch (err) {
    throw err;
  }
};

const runnz = async () => {
  await downloadFile();
  let NEZHA_TLS = '';
  let command = '';
  if (NEZHA_SERVER && NEZHA_PORT && NEZHA_KEY) {
    const tlsPorts = ['443', '8443', '2096', '2087', '2083', '2053'];
    NEZHA_TLS = tlsPorts.includes(NEZHA_PORT) ? '--tls' : '';
    command = `nohup ./npm -s ${NEZHA_SERVER}:${NEZHA_PORT} -p ${NEZHA_KEY} ${NEZHA_TLS} >/dev/null 2>&1 &`;
  } else if (NEZHA_SERVER && NEZHA_KEY) {
    if (!NEZHA_PORT) {
      const port = NEZHA_SERVER.includes(':') ? NEZHA_SERVER.split(':').pop() : '';
      const tlsPorts = new Set(['443', '8443', '2096', '2087', '2083', '2053']);
      const nezhatls = tlsPorts.has(port) ? 'true' : 'false';
      const configYaml = `
client_secret: ${NEZHA_KEY}
debug: false
disable_auto_update: true
disable_command_execute: false
disable_force_update: true
disable_nat: false
disable_send_query: false
gpu: false
insecure_tls: true
ip_report_period: 1800
report_delay: 4
server: ${NEZHA_SERVER}
skip_connection_count: true
skip_procs_count: true
temperature: false
tls: ${nezhatls}
use_gitee_to_upgrade: false
use_ipv6_country_code: false
uuid: ${UUID}`;
      fs.writeFileSync('config.yaml', configYaml);
    }
    command = `nohup ./npm -c config.yaml >/dev/null 2>&1 &`;
  } else {
    return;
  }
  try {
    exec(command, { shell: '/bin/bash' });
    console.log('npm is running');
  } catch (error) {
    console.error(`npm running error: ${error}`);
  }
};

// ---------------------------------------------------------
// Argo 隧道下载与运行 (新增)
// ---------------------------------------------------------
const getArgoUrl = () => {
  const arch = os.arch();
  if (arch === 'arm' || arch === 'arm64' || arch === 'aarch64') {
    return 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64';
  }
  return 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64';
};

const downloadArgo = async () => {
  const isEnabled = ARGO_ENABLE === true || ARGO_ENABLE === 'true' || Boolean(ARGO_AUTH);
  if (!isEnabled) return false;
  if (fs.existsSync('bot')) return true;

  try {
    const url = getArgoUrl();
    const response = await axios({ method: 'get', url: url, responseType: 'stream', timeout: 60000 });
    const writer = fs.createWriteStream('bot');
    response.data.pipe(writer);
    return new Promise((resolve, reject) => {
      writer.on('finish', () => {
        console.log('bot (cloudflared) download successfully');
        exec('chmod +x bot', (err) => {
          if (err) reject(err);
          resolve(true);
        });
      });
      writer.on('error', reject);
    });
  } catch (err) {
    console.error(`bot download error: ${err.message}`);
    return false;
  }
};

const runArgo = async () => {
  const downloaded = await downloadArgo();
  if (!downloaded) return;

  const targetUrl = `http://127.0.0.1:${PORT}`;
  let command = '';

  if (ARGO_AUTH) {
    // 固定隧道 (Token)
    command = `nohup ./bot tunnel --edge-ip-version auto --no-autoupdate --protocol http2 run --token "${ARGO_AUTH}" --url "${targetUrl}" >/dev/null 2>&1 &`;
  } else {
    // 临时隧道 (Quick Tunnel)
    if (fs.existsSync('argo.log')) fs.unlinkSync('argo.log');
    command = `nohup ./bot tunnel --edge-ip-version auto --no-autoupdate --protocol http2 --url "${targetUrl}" > argo.log 2>&1 &`;
  }

  try {
    exec(command, { shell: '/bin/bash' });
    console.log('Argo tunnel is running');
  } catch (error) {
    console.error(`Argo running error: ${error}`);
    return;
  }

  // 若使用临时隧道且未手动指定域名，则自动轮询日志提取分配的 trycloudflare.com 域名
  if (!ARGO_AUTH && !ARGO_DOMAIN) {
    let attempts = 0;
    const checkTimer = setInterval(() => {
      attempts++;
      if (fs.existsSync('argo.log')) {
        const logContent = fs.readFileSync('argo.log', 'utf8');
        const match = logContent.match(/https:\/\/([a-zA-Z0-9-]+\.trycloudflare\.com)/);
        if (match && match[1]) {
          ARGO_DOMAIN = match[1];
          IP = ARGO_DOMAIN;
          console.log(`Argo Quick Tunnel domain assigned: ${ARGO_DOMAIN}`);
          clearInterval(checkTimer);
          addAccessTask();
        }
      }
      if (attempts >= 25) {
        console.warn('Timed out waiting for Argo Quick Tunnel domain');
        clearInterval(checkTimer);
      }
    }, 2000);
  }
};

// 添加自动保活任务
async function addAccessTask() {
  if (AUTO_ACCESS !== true && AUTO_ACCESS !== 'true') return;
  try {
    const activeDomain = ARGO_DOMAIN || DOMAIN;
    if (!activeDomain) return;
    const fullURL = `https://${activeDomain}`;
    const command = `curl -X POST "https://oooo.serv00.net/add-url" -H "Content-Type: application/json" -d '{"url": "${fullURL}"}'`;
    exec(command, (error, stdout) => {
      if (error) {
        console.error('Error sending request:', error.message);
        return;
      }
      console.log('Automatic Access Task added successfully:', stdout);
    });
  } catch (error) {
    console.error('Error added Task:', error.message);
  }
}

// VLS 解析
function parse_uuid(uuid) {
  uuid = uuid.replaceAll('-', '');
  const r = [];
  for (let index = 0; index < 16; index++) {
    r.push(parseInt(uuid.substr(index * 2, 2), 16));
  }
  return r;
}

async function read_vless_header(reader, cfg_uuid_str) {
  let readed_len = 0;
  let header = new Uint8Array();
  let read_result = { value: header, done: false };
  async function inner_read_until(offset) {
    if (read_result.done) {
      throw new Error('header length too short');
    }
    const len = offset - readed_len;
    if (len < 1) return;
    read_result = await read_atleast(reader, len);
    readed_len += read_result.value.length;
    header = concat_typed_arrays(header, read_result.value);
  }
  await inner_read_until(1 + 16 + 1);
  const version = header[0];
  const uuid = header.slice(1, 1 + 16);
  const cfg_uuid = parse_uuid(cfg_uuid_str);
  if (!validate_uuid(uuid, cfg_uuid)) {
    throw new Error(`invalid UUID`);
  }
  const pb_len = header[1 + 16];
  const addr_plus1 = 1 + 16 + 1 + pb_len + 1 + 2 + 1;
  await inner_read_until(addr_plus1 + 1);
  const cmd = header[1 + 16 + 1 + pb_len];
  const COMMAND_TYPE_TCP = 1;
  if (cmd !== COMMAND_TYPE_TCP) {
    throw new Error(`unsupported command: ${cmd}`);
  }
  const port = (header[addr_plus1 - 1 - 2] << 8) + header[addr_plus1 - 1 - 1];
  const atype = header[addr_plus1 - 1];
  const ADDRESS_TYPE_IPV4 = 1;
  const ADDRESS_TYPE_STRING = 2;
  const ADDRESS_TYPE_IPV6 = 3;
  let header_len = -1;
  if (atype === ADDRESS_TYPE_IPV4) {
    header_len = addr_plus1 + 4;
  } else if (atype === ADDRESS_TYPE_IPV6) {
    header_len = addr_plus1 + 16;
  } else if (atype === ADDRESS_TYPE_STRING) {
    header_len = addr_plus1 + 1 + header[addr_plus1];
  }
  if (header_len < 0) {
    throw new Error('read address type failed');
  }
  await inner_read_until(header_len);
  const idx = addr_plus1;
  let hostname = '';
  if (atype === ADDRESS_TYPE_IPV4) {
    hostname = header.slice(idx, idx + 4).join('.');
  } else if (atype === ADDRESS_TYPE_STRING) {
    hostname = new TextDecoder().decode(header.slice(idx + 1, idx + 1 + header[idx]));
  } else if (atype === ADDRESS_TYPE_IPV6) {
    hostname = header
      .slice(idx, idx + 16)
      .reduce((s, b2, i2, a) => i2 % 2 ? s.concat(((a[i2 - 1] << 8) + b2).toString(16)) : s, [])
      .join(':');
  }
  if (!hostname) {
    log('error', 'Failed to parse hostname');
    throw new Error('parse hostname failed');
  }
  log('info', `VLS connection to ${hostname}:${port}`);
  return {
    hostname,
    port,
    data: header.slice(header_len),
    resp: new Uint8Array([version, 0]),
  };
}

async function read_atleast(reader, n) {
  const buffs = [];
  let done = false;
  while (n > 0 && !done) {
    const r = await reader.read();
    if (r.value) {
      const b = new Uint8Array(r.value);
      buffs.push(b);
      n -= b.length;
    }
    done = r.done;
  }
  if (n > 0) {
    throw new Error(`not enough data to read`);
  }
  return {
    value: concat_typed_arrays(...buffs),
    done,
  };
}

async function parse_header(uuid_str, client) {
  log('debug', 'Starting to parse VLESS header');
  const reader = client.readable.getReader();
  try {
    const vless = await read_vless_header(reader, uuid_str);
    log('debug', 'VLESS header parsed successfully');
    return vless;
  } catch (err) {
    log('error', `VLESS header parse error: ${err.message}`);
    throw new Error(`read vless header error: ${err.message}`);
  } finally {
    reader.releaseLock();
  }
}

async function connect_remote(hostname, port) {
  const timeout = 10000;
  try {
    let resolvedHostname = hostname;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(hostname) && !hostname.startsWith('[')) {
      try {
        resolvedHostname = await customDnsResolver.resolve(hostname);
        log('debug', `DNS resolved ${hostname} to ${resolvedHostname}`);
      } catch (dnsErr) {
        log('warn', `DNS resolution failed for ${hostname}, using original hostname: ${dnsErr.message}`);
      }
    }
    const conn = await timed_connect(resolvedHostname, port, timeout);
    conn.setNoDelay(SETTINGS.TCP_NODELAY);
    conn.setKeepAlive(SETTINGS.TCP_KEEPALIVE, 1000);
    if (conn.setReadBuffer) conn.setReadBuffer(SETTINGS.READ_BUFFER_SIZE);
    if (conn.setWriteBuffer) conn.setWriteBuffer(SETTINGS.WRITE_BUFFER_SIZE);
    if (conn._handle && conn._handle.setNoDelay) conn._handle.setNoDelay(true);
    log('info', `Connected to ${hostname}(${resolvedHostname}):${port} with optimized settings`);
    return conn;
  } catch (err) {
    log('error', `Connection failed: ${err.message}`);
    throw err;
  }
}

function timed_connect(hostname, port, ms) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection({ host: hostname, port: port });
    const handle = setTimeout(() => {
      reject(new Error(`connect timeout`));
    }, ms);
    conn.on('connect', () => {
      clearTimeout(handle);
      resolve(conn);
    });
    conn.on('error', (err) => {
      clearTimeout(handle);
      reject(err);
    });
  });
}

const sessions = new Map();

function cleanupExpiredSessions() {
  const now = Date.now();
  const expiredSessions = [];
  for (const [uuid, session] of sessions) {
    if (now - session.lastActivity > SETTINGS.MAX_SESSION_AGE) {
      expiredSessions.push(uuid);
    }
  }
  for (const uuid of expiredSessions) {
    const session = sessions.get(uuid);
    if (session) {
      log('debug', `Cleaning up expired session: ${uuid}`);
      session.cleanup();
    }
  }
  if (expiredSessions.length > 0) {
    log('info', `Cleaned up ${expiredSessions.length} expired sessions`);
  }
}

setInterval(cleanupExpiredSessions, SETTINGS.SESSION_CLEANUP_INTERVAL);

const performanceStats = {
  totalConnections: 0,
  activeConnections: 0,
  totalBytesTransferred: 0,
  averageSpeed: 0,
  peakMemoryUsage: 0,
  startTime: Date.now()
};

function monitorMemory() {
  const memUsage = process.memoryUsage();
  const memMB = Math.round(memUsage.heapUsed / 1024 / 1024);
  const rssMB = Math.round(memUsage.rss / 1024 / 1024);
  performanceStats.peakMemoryUsage = Math.max(performanceStats.peakMemoryUsage, memMB);
  const uptime = Math.round((Date.now() - performanceStats.startTime) / 1000);
  const avgSpeed = performanceStats.totalBytesTransferred > 0 ? Math.round(performanceStats.totalBytesTransferred / uptime / 1024) : 0;
  log('debug', `Memory: Heap ${memMB}MB, RSS ${rssMB}MB, Sessions: ${sessions.size}, Speed: ${avgSpeed}KB/s`);
  if (memMB > 500) {
    log('warn', `High memory usage detected: ${memMB}MB, forcing garbage collection`);
    if (global.gc) {
      global.gc();
      const newMemUsage = process.memoryUsage();
      const newMemMB = Math.round(newMemUsage.heapUsed / 1024 / 1024);
      log('info', `After GC: ${newMemMB}MB (freed ${memMB - newMemMB}MB)`);
    }
  }
}

function logPerformanceStats() {
  const uptime = Math.round((Date.now() - performanceStats.startTime) / 1000);
  const avgSpeed = performanceStats.totalBytesTransferred > 0 ? Math.round(performanceStats.totalBytesTransferred / uptime / 1024) : 0;
  log('info', `Performance Stats - Uptime: ${uptime}s, Connections: ${performanceStats.totalConnections}, Active: ${sessions.size}, Transferred: ${Math.round(performanceStats.totalBytesTransferred / 1024 / 1024)}MB, Avg Speed: ${avgSpeed}KB/s, Peak Memory: ${performanceStats.peakMemoryUsage}MB`);
}

setInterval(monitorMemory, 30000);
setInterval(logPerformanceStats, 300000);

class Session {
  constructor(uuid) {
    this.uuid = uuid;
    this.nextSeq = 0;
    this.downstreamStarted = false;
    this.lastActivity = Date.now();
    this.vlessHeader = null;
    this.remote = null;
    this.initialized = false;
    this.responseHeader = null;
    this.headerSent = false;
    this.bufferedData = new Map();
    this.cleaned = false;
    this.pendingPackets = [];
    this.currentStreamRes = null;
    this.pendingBuffers = new Map();
    this.cleanupTimer = null;
    this.eventListeners = new Set();
    this.bytesTransferred = 0;
    this.startTime = Date.now();
    log('debug', `Created new session with UUID: ${uuid}`);
    performanceStats.totalConnections++;
    performanceStats.activeConnections++;
    this.cleanupTimer = setTimeout(() => {
      this.cleanup();
    }, SETTINGS.MAX_SESSION_AGE);
  }

  async initializeVLESS(firstPacket) {
    if (this.initialized) return true;
    try {
      log('debug', 'Initializing VLESS connection from first packet');
      const readable = new ReadableStream({
        start(controller) {
          controller.enqueue(firstPacket);
          controller.close();
        }
      });
      const client = { readable: readable, writable: new WritableStream() };
      this.vlessHeader = await parse_header(SETTINGS.UUID, client);
      log('info', `VLESS header parsed: ${this.vlessHeader.hostname}:${this.vlessHeader.port}`);
      this.remote = await connect_remote(this.vlessHeader.hostname, this.vlessHeader.port);
      log('info', 'Remote connection established');
      this.initialized = true;
      return true;
    } catch (err) {
      log('error', `Failed to initialize VLESS: ${err.message}`);
      return false;
    }
  }

  async processPacket(seq, data) {
    try {
      this.lastActivity = Date.now();
      this.pendingBuffers.set(seq, data);
      log('debug', `Buffered packet seq=${seq}, size=${data.length}`);
      if (seq === 0 && !this.initialized) {
        const packetData = this.pendingBuffers.get(0);
        this.pendingBuffers.delete(0);
        if (!await this.initializeVLESS(packetData)) {
          throw new Error('Failed to initialize VLESS connection');
        }
        this.responseHeader = Buffer.from([0x00, 0x00]);
        await this._writeToRemote(this.vlessHeader.data);
        await this._processPendingPackets();
        return true;
      }
      if (this.initialized) {
        await this._writeToRemote(data);
        return true;
      }
      if (!this.initialized) {
        log('debug', `Waiting for initialization, buffering packet seq=${seq}`);
        return true;
      }
      if (this.pendingBuffers.size > SETTINGS.MAX_BUFFERED_POSTS) {
        throw new Error('Too many buffered packets');
      }
      return true;
    } catch (err) {
      log('error', `Process packet error: ${err.message}`);
      throw err;
    }
  }

  async _processPendingPackets() {
    const sortedSeqs = Array.from(this.pendingBuffers.keys()).sort((a, b) => a - b);
    for (const seq of sortedSeqs) {
      if (seq > 0) {
        const data = this.pendingBuffers.get(seq);
        this.pendingBuffers.delete(seq);
        if (this.initialized) {
          await this._writeToRemote(data);
          log('debug', `Processed pending packet seq=${seq}`);
        }
      }
    }
  }

  async _writeToRemote(data) {
    if (!this.remote || this.remote.destroyed) {
      throw new Error('Remote connection not available');
    }
    return new Promise((resolve, reject) => {
      this.remote.write(data, (err) => {
        if (err) {
          log('error', `Failed to write to remote: ${err.message}`);
          reject(err);
        } else {
          this.bytesTransferred += data.length;
          resolve();
        }
      });
    });
  }

  cleanup() {
    if (!this.cleaned) {
      this.cleaned = true;
      performanceStats.totalBytesTransferred += this.bytesTransferred;
      performanceStats.activeConnections--;
      const duration = Date.now() - this.startTime;
      const speed = this.bytesTransferred > 0 ? Math.round(this.bytesTransferred / duration * 1000 / 1024) : 0;
      log('debug', `Cleaning up session ${this.uuid} - Duration: ${Math.round(duration / 1000)}s, Transferred: ${Math.round(this.bytesTransferred / 1024)}KB, Speed: ${speed}KB/s`);
      if (this.cleanupTimer) {
        clearTimeout(this.cleanupTimer);
        this.cleanupTimer = null;
      }
      if (this.remote) {
        this.remote.removeAllListeners();
        this.remote.destroy();
        this.remote = null;
      }
      if (this.currentStreamRes) {
        this.currentStreamRes.removeAllListeners();
        this.currentStreamRes = null;
      }
      this.pendingBuffers.clear();
      this.bufferedData.clear();
      this.pendingPackets = [];
      this.eventListeners.clear();
      this.initialized = false;
      this.headerSent = false;
      sessions.delete(this.uuid);
    }
  }
}

// 获取ISP信息
async function getISPInfo() {
  try {
    const response = await axios.get('https://api.ip.sb/geoip', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      timeout: 5000
    });
    const data = response.data;
    const country = data.country_code || 'Unknown';
    const org = data.isp || 'Unknown';
    const isp = `${country}-${org}`.replace(/[^a-zA-Z0-9\-_]/g, '_');
    log('info', `ISP info obtained: ${isp}`);
    return isp;
  } catch (err) {
    log('error', `Failed to get ISP info: ${err.message}`);
    return 'Unknown_ISP';
  }
}

// 获取服务器IP或域名
async function getServerIP() {
  if (ARGO_DOMAIN) return ARGO_DOMAIN;
  if (DOMAIN) return DOMAIN;

  const ipServices = ['https://ipv4.ip.sb', 'https://ipinfo.io/ip', 'https://ifconfig.me'];
  for (const service of ipServices) {
    try {
      const response = await axios.get(service, {
        timeout: 5000,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
      });
      const ip = response.data.trim();
      if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
        log('info', `Got server IP: ${ip} from ${service}`);
        return ip;
      }
    } catch (err) {
      log('debug', `Failed to get IP from ${service}: ${err.message}`);
    }
  }
  try {
    const response = await axios.get('https://ipv6.ip.sb', {
      timeout: 5000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    const ipv6 = response.data.trim();
    if (ipv6) {
      log('info', `Got IPv6 address: ${ipv6}`);
      return `[${ipv6}]`;
    }
  } catch (ipv6Err) {
    log('debug', 'IPv6 fallback failed:', ipv6Err.message);
  }
  log('warn', 'Failed to get server IP, using localhost');
  return 'localhost';
}

// 异步获取IP和ISP信息
let IP = 'localhost';
let ISP = 'Unknown_ISP';
Promise.all([
  getServerIP().then(ip => { IP = ip; }),
  getISPInfo().then(isp => { ISP = isp; })
]).then(() => {
  log('info', `Server info: IP=${IP}, ISP=${ISP}`);
}).catch(err => {
  log('error', `Failed to get server info: ${err.message}`);
});

// 创建http服务
const server = http.createServer((req, res) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
    'X-Padding': generatePadding(100, 1000),
  };

  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Hello, World\n');
    return;
  }

  if (req.url === `/${SUB_PATH}`) {
    const nodeName = NAME ? `${NAME}-${ISP}` : ISP;
    const activeHost = ARGO_DOMAIN || DOMAIN || IP;
    const hasDomain = Boolean(ARGO_DOMAIN || DOMAIN);
    const port = hasDomain ? 443 : PORT;
    const security = hasDomain ? 'tls' : 'none';

    const vlessURL = `vless://${UUID}@${activeHost}:${port}?encryption=none&security=${security}&sni=${activeHost}&alpn=h2%2Chttp%2F1.1&fp=chrome&allowInsecure=1&type=xhttp&host=${activeHost}&path=${SETTINGS.XPATH}&mode=packet-up#${nodeName}`;
    const base64Content = Buffer.from(vlessURL).toString('base64');
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(base64Content + '\n');
    return;
  }

  // VLS 请求处理
  const pathMatch = req.url.match(new RegExp(`${XPATH}/([^/]+)(?:/([0-9]+))?$`));
  if (!pathMatch) {
    res.writeHead(404);
    res.end();
    return;
  }
  const uuid = pathMatch[1];
  const seq = pathMatch[2] ? parseInt(pathMatch[2]) : null;

  if (req.method === 'GET' && !seq) {
    const hijacker = res.socket;
    if (!hijacker) {
      log('error', 'HTTP Hijacking not supported');
      res.writeHead(500);
      res.end();
      return;
    }
    let session = sessions.get(uuid);
    if (!session) {
      session = new Session(uuid);
      sessions.set(uuid, session);
      log('info', `Created new session for GET: ${uuid}`);
    }
    session.downstreamStarted = true;

    const httpResponse = 'HTTP/1.1 200 OK\r\n' +
      'Content-Type: application/octet-stream\r\n' +
      'Connection: close\r\n' +
      '\r\n';
    try {
      hijacker.write(httpResponse);
      log('debug', `Sent HTTP response header for session: ${uuid}`);
    } catch (err) {
      log('error', `Failed to write HTTP response: ${err.message}`);
      session.cleanup();
      return;
    }

    let waitCount = 0;
    const maxWait = 600;
    const waitForResponse = () => {
      if (session.initialized && session.responseHeader) {
        try {
          hijacker.write(session.responseHeader);
          log('debug', `Sent VLESS response header for session: ${uuid}`);
          session.remote.on('data', (chunk) => {
            try {
              if (!hijacker.destroyed) hijacker.write(chunk);
            } catch (err) {
              log('debug', `Error writing to client: ${err.message}`);
              session.cleanup();
            }
          });
          hijacker.on('data', (chunk) => {
            try {
              if (!session.remote.destroyed) session.remote.write(chunk);
            } catch (err) {
              log('debug', `Error writing to remote: ${err.message}`);
              session.cleanup();
            }
          });
          session.remote.on('close', () => {
            if (!hijacker.destroyed) hijacker.end();
          });
          session.remote.on('error', (err) => {
            log('debug', `Remote connection error: ${err.message}`);
            if (!hijacker.destroyed) hijacker.end();
          });
          hijacker.on('close', () => {
            log('debug', `Client connection closed for session: ${uuid}`);
            session.cleanup();
          });
          hijacker.on('error', (err) => {
            log('debug', `Client connection error for session: ${uuid}: ${err.message}`);
            session.cleanup();
          });
        } catch (err) {
          log('error', `Failed to write VLESS response: ${err.message}`);
          session.cleanup();
        }
      } else if (waitCount < maxWait) {
        waitCount++;
        setTimeout(waitForResponse, 50);
      } else {
        log('error', `Session initialization timeout for: ${uuid}`);
        session.cleanup();
        hijacker.end();
      }
    };
    waitForResponse();
    return;
  }

  // 处理上行流
  if (req.method === 'POST' && seq !== null) {
    let session = sessions.get(uuid);
    if (!session) {
      session = new Session(uuid);
      sessions.set(uuid, session);
      log('info', `Created new session for POST: ${uuid}`);
      setTimeout(() => {
        const currentSession = sessions.get(uuid);
        if (currentSession && !currentSession.downstreamStarted) {
          log('warn', `Session ${uuid} timed out without downstream`);
          currentSession.cleanup();
        }
      }, SETTINGS.SESSION_TIMEOUT);
    }
    let data = [];
    let size = 0;
    let headersSent = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > SETTINGS.MAX_POST_SIZE) {
        if (!headersSent) {
          res.writeHead(413);
          res.end();
          headersSent = true;
        }
        return;
      }
      data.push(chunk);
    });
    req.on('end', async () => {
      if (headersSent) return;
      try {
        const buffer = Buffer.concat(data);
        log('info', `Processing packet: seq=${seq}, size=${buffer.length}`);
        await session.processPacket(seq, buffer);
        if (!headersSent) {
          res.writeHead(200, headers);
          headersSent = true;
        }
        res.end();
      } catch (err) {
        log('error', `Failed to process POST request: ${err.message}`);
        session.cleanup();
        if (!headersSent) {
          res.writeHead(500);
          headersSent = true;
        }
        res.end();
      }
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

server.on('secureConnection', (socket) => {
  log('debug', `New secure connection using: ${socket.alpnProtocol || 'http/1.1'}`);
});

function generatePadding(min, max) {
  const length = min + Math.floor(Math.random() * (max - min));
  return Buffer.from(Array(length).fill('X').join('')).toString('base64');
}

server.keepAliveTimeout = 300000;
server.headersTimeout = 60000;
server.requestTimeout = 300000;
server.timeout = 300000;
server.maxConnections = 1000;

server.on('upgrade', (request, socket, head) => {
  log('debug', 'HTTP upgrade request received');
});

server.on('connection', (socket) => {
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 1000);
  socket.setTimeout(300000);
  if (socket.setReadBuffer) socket.setReadBuffer(SETTINGS.READ_BUFFER_SIZE);
  if (socket.setWriteBuffer) socket.setWriteBuffer(SETTINGS.WRITE_BUFFER_SIZE);
});

server.on('error', (err) => {
  log('error', `Server error: ${err.message}`);
});

// 运行 5 分钟后自动删除二进制文件与日志，避免容器磁盘占用或平台检测
const delFiles = () => {
  ['npm', 'config.yaml', 'bot', 'argo.log'].forEach(file => fs.unlink(file, () => {}));
};

server.listen(PORT, () => {
  runnz();
  runArgo();
  setTimeout(() => {
    delFiles();
  }, 300000);
  addAccessTask();
  console.log(`Server is running on port ${PORT}`);
});
