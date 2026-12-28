#!/usr/bin/env node
/**
 * fetch-aihot-daily.mjs — 从 AIHOT API 抓取每日 AI 快讯，格式化为博客文章并推送
 *
 * 兜底策略：
 * 1. 调 AIHOT v1 daily API (主力, 10s 超时)
 * 2. 失败 → fallback 到 v1 items API (window=24h, 10s 超时)
 * 3. 都失败 → 不写空文件，退出码 1（让定时任务标记失败，不再静默）
 *
 * 注意：AIHOT 已于 2026-10-31 停用 aihot.virxact.com 的 /api/public/* 旧接口，
 * 域名跳转到 aihot.news，接口迁移到 /api/v1/*。旧接口只会返回 404。
 *
 * 用法: node scripts/fetch-aihot-daily.mjs
 */

import { writeFileSync, existsSync } from 'fs';
import { execSync } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BLOG_DIR = join(__dirname, '..', 'src', 'content', 'blog');
const SITE_DIR = join(__dirname, '..');

const AIHOT_BASE = 'https://aihot.news';
const FETCH_TIMEOUT_MS = 10000;

// AIHOT 2.0（2026-11-30 起）：旧 aihot-skill/0.3.0 UA 已停用返回 410，
// 程序化同步必须用 aihot-api/2.0.0；接口只接受压缩响应（Node fetch 默认带 gzip）。
const AIHOT_UA = 'aihot-api/2.0.0';

// 北京时间日期，支持传入日期参数做补发：node scripts/fetch-aihot-daily.mjs 2026-11-23
const dateArg = (process.argv[2] || '').trim();
const now = new Date();
const beijingOffset = 8 * 60 * 60 * 1000;
const beijingNow = new Date(now.getTime() + beijingOffset);
const YYYY = beijingNow.getUTCFullYear();
const MM = String(beijingNow.getUTCMonth() + 1).padStart(2, '0');
const DD = String(beijingNow.getUTCDate()).padStart(2, '0');
const todayStr = /^\d{4}-\d{2}-\d{2}$/.test(dateArg) ? dateArg : `${YYYY}-${MM}-${DD}`;
const filename = `daily-ai-${todayStr}.md`;
const filepath = join(BLOG_DIR, filename);

// 分类映射
const CATEGORY_TO_LABEL = {
  'ai-models': '模型发布/更新',
  'ai-products': '产品发布/更新',
  'industry': '行业动态',
  'paper': '论文研究',
  'tip': '技巧与观点',
};

const SECTION_EMOJI = {
  '模型发布/更新': '🤖',
  '产品发布/更新': '🚀',
  '行业动态': '📰',
  '论文研究': '📚',
  '技巧与观点': '💡',
};

const SECTION_ORDER = ['模型发布/更新', '产品发布/更新', '行业动态', '论文研究', '技巧与观点'];

// ============ 数据获取 ============

// 网络层失败（DNS 抖动、连接被重置）多为瞬时故障。2026-12-02 12:30 那次定时
// 就是 296ms 内两次 fetch 全挂（fetch failed）直接退出码 1，白白空跑一天。
// 因此这里对瞬时故障重试两次，把「不可达」的判定留给真正的持续故障。
const FETCH_ATTEMPTS = 3;
const FETCH_RETRY_DELAY_MS = 1500;

async function fetchOnce(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      headers: { 'User-Agent': AIHOT_UA, Accept: 'application/json', ...(options.headers || {}) },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  let lastErr;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    try {
      return await fetchOnce(url, options, timeoutMs);
    } catch (e) {
      lastErr = e;
      if (attempt < FETCH_ATTEMPTS) {
        const delay = FETCH_RETRY_DELAY_MS * attempt;
        console.log(`   ↳ 第 ${attempt} 次请求失败（${e.message}），${delay}ms 后重试...`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
}

// 主力：v1 latest daily API
async function fetchDaily() {
  const dailyUrl = dateArg
    ? `${AIHOT_BASE}/api/v1/dailies/${todayStr}`
    : `${AIHOT_BASE}/api/v1/dailies/latest`;
  console.log(`📡 尝试 AIHOT daily API（${todayStr}）...`);
  const res = await fetchWithTimeout(dailyUrl);
  if (!res.ok) throw new Error(`daily API HTTP ${res.status}`);
  const data = await res.json();
  const report = data.report;
  if (!report || !report.sections || report.sections.length === 0) {
    throw new Error('daily API 返回空 sections');
  }
  return { source: 'daily', data: report };
}

// fallback：v1 items API (过去24小时精选)
async function fetchItems24h() {
  console.log('📡 fallback 到 AIHOT v1 items API (24h)...');
  const url = `${AIHOT_BASE}/api/v1/items?mode=selected&window=24h&limit=50`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) throw new Error(`items API HTTP ${res.status}`);
  const data = await res.json();
  if (!data.items || data.items.length === 0) throw new Error('items API 返回空');
  return { source: 'items', data };
}

// ============ 格式化 ============

// 从 daily API 数据提取统一格式
function parseDaily(data) {
  const sections = {};
  for (const section of data.sections) {
    sections[section.label] = (section.items || []).map(item => ({
      title: item.title || '',
      summary: item.summary || '',
      source: item.source?.name || '',
      url: item.links?.original || '',
      permalink: item.links?.original || item.links?.aihot || '', // 优先原帖链接
    }));
  }
  // 快讯
  const flashes = (data.flashes || []).map(f => ({
    title: f.title || '',
    summary: '',
    source: f.source?.name || '',
    url: f.links?.original || '',
    permalink: f.links?.original || f.links?.aihot || '', // 优先原帖链接
    isFlash: true,
  }));
  if (flashes.length > 0) {
    sections['快讯'] = flashes;
  }
  return sections;
}

// 从 items API 数据提取统一格式（按 category 分组）
function parseItems(data) {
  const sections = {};
  for (const item of data.items) {
    const label = CATEGORY_TO_LABEL[item.category] || '其他';
    if (!sections[label]) sections[label] = [];
    sections[label].push({
      title: item.title || '',
      summary: item.summary || '',
      source: item.source?.name || '',
      url: item.links?.original || '',
      permalink: item.links?.original || item.links?.aihot || '', // 优先原帖链接
    });
  }
  return sections;
}

// 生成 description（取前3条标题拼接）
function generateDescription(sections) {
  const allItems = SECTION_ORDER
    .filter(s => sections[s])
    .flatMap(s => sections[s].filter(i => !i.isFlash));
  const top3 = allItems.slice(0, 3).map(i => {
    const t = i.title.length > 30 ? i.title.substring(0, 30) + '...' : i.title;
    return t;
  });
  return top3.join('、') || '今日 AI 圈动态';
}

// 格式化为博客 markdown
function formatBlog(sections, sourceType) {
  let description = generateDescription(sections);
  let md = '';
  let counter = 0;
  let totalItems = 0;

  // frontmatter
  md += `---\n`;
  md += `title: 'AI 每日快讯 | ${todayStr}'\n`;
  md += `description: '${description.replace(/'/g, "\\'")}'\n`;
  md += `pubDate: ${todayStr}T12:30:00+08:00\n`;
  md += `tags: ['AI', '每日快讯', 'LLM', 'OpenAI', 'arXiv']\n`;
  md += `---\n\n`;

  // sections
  const allLabels = [...SECTION_ORDER, '快讯'].filter(l => sections[l] && sections[l].length > 0);

  for (const label of allLabels) {
    const emoji = SECTION_EMOJI[label] || '📌';
    const items = sections[label];
    totalItems += items.length;
    md += `## ${emoji} ${label}\n\n`;

    for (const item of items) {
      counter++;
      if (item.isFlash) {
        // 快讯格式：简短一行
        md += `- **${item.title}** — ${item.source}（[${item.permalink}](${item.permalink})）\n`;
      } else {
        md += `### ${counter}. **${item.title}** — ${item.source}\n\n`;
        if (item.summary) {
          md += `${item.summary}\n\n`;
        }
        md += `[阅读全文](${item.permalink})\n\n`;
      }
    }
    md += `---\n\n`;
  }

  // footer
  md += `\n*本文由 [AIHOT](https://aihot.news) 提供数据支持，每日自动生成。*\n`;

  console.log(`📝 格式化完成：${totalItems} 条，来源 ${sourceType}`);
  return md;
}

// ============ Git 推送 ============

// push 走的是 remote.origin.pushurl（SSH），但旧配置的 fetch 走 HTTPS。
// 本机 HTTPS fetch 会报 "Error in the HTTP2 framing layer" 甚至长时间挂死，
// 导致旧代码的「push 失败 → git fetch origin」恢复路径根本跑不通。
// 除了在 git config 里把 origin 改成 SSH，脚本自身也保留 SSH 优先策略作抵消底。
const PUSH_SSH_URL = 'git@github.com:Learnfordo/learnfordo.github.io.git';
// 兼底走 HTTPS 时必须写完整 URL：origin 已被改成 SSH 地址，
// 直接 `git -c http.proxy=... fetch origin` 根本不会用到 http.proxy。
const PUSH_HTTPS_URL = 'https://github.com/Learnfordo/learnfordo.github.io.git';
const PUSH_MAX_ATTEMPTS = 3;

// 定时任务 timeoutSeconds=300。2026-12-10 那次就是因为重试循环无上限地拖到 300s
// 被 SIGTERM 杀掉（status=timeout），连「干净地报错」都做不到。
// 这里给整个脚本设一个硬预算，git 阶段用完就干净退出。
const SCRIPT_START_MS = Date.now();
const TOTAL_BUDGET_MS = 240000;
/** 剩余可用预算（毫秒）。 */
const remainingMs = () => TOTAL_BUDGET_MS - (Date.now() - SCRIPT_START_MS);

// 公司网直连 github 不通：22/443 全部超时（VPN 内网 DNS 能解析但出不去）。
// 但本机 Clash（verge-mih，mixed 端口 7897）可以通，实测 `curl -x` 200 / `nc -X 5`
// 建 22 端口成功。所以启动时探测一下本地代理：有就走代理，没有就直连。
// 这一步是 2026-12-08~12-11 连续四天失败的真正修复。
const PROXY_CANDIDATE_PORTS = [7897, 7890, 1080];

function detectLocalProxyPort() {
  // 环境变量已经指定代理就不用探测了
  const fromEnv = process.env.ALL_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy;
  if (fromEnv) return null;
  for (const port of PROXY_CANDIDATE_PORTS) {
    try {
      execSync(`nc -z -G 1 127.0.0.1 ${port}`, { stdio: 'pipe', timeout: 3000 });
      return port;
    } catch {
      /* 端口没人听，试下一个 */
    }
  }
  return null;
}

const PROXY_PORT = detectLocalProxyPort();

// SSH 连接选项：代理可用就走 SOCKS5（Clash mixed 端口同时支持 http/socks5），
// 不论走不走代理都加 ConnectTimeout，网络不通时快速失败而不是干等。
const SSH_OPTS = [
  'BatchMode=yes',
  'ConnectTimeout=10',
  'StrictHostKeyChecking=accept-new',
  'ServerAliveInterval=5',
  'ServerAliveCountMax=3',
  ...(PROXY_PORT === null ? [] : [`ProxyCommand="nc -X 5 -x 127.0.0.1:${PROXY_PORT} %h %p"`]),
];

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_SSH_COMMAND: `ssh ${SSH_OPTS.map((o) => `-o ${o}`).join(' ')}`,
};

// HTTPS 兼底路径（partial clone 懒加载对象也走这里）同样要用代理
const HTTP_PROXY_ARGS = PROXY_PORT === null ? '' : `-c http.proxy=http://127.0.0.1:${PROXY_PORT}`;

console.log(
  PROXY_PORT === null
    ? '🌐 git 直连 127.0.0.1 无本地代理'
    : `🌐 git 经本地代理 127.0.0.1:${PROXY_PORT}`,
);

// Clash 选中的节点隔几天就挂，症状是 `Connection closed by UNKNOWN port 65535`
// 或 `curl -x` 对任何外网都返 000。与其人工切节点，推送失败时直接切到
// URLTest 分组「♻️ 自动选择」，让 Clash 自己挑延迟最低的活节点。
// 注：Clash Verge 的 external-controller 开在 unix socket（不是 TCP 9097）。
const CLASH_SELECTOR_GROUP = '🔰 节点选择';
const CLASH_AUTO_GROUP = '♻️ 自动选择';

function clashSocketPath() {
  try {
    const out = execSync('ls /var/folders/*/*/T/verge-mihomo.sock 2>/dev/null | head -1', {
      encoding: 'utf-8',
      timeout: 5000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** 把 Clash 主选择分组切到自动选择（URLTest）；返回是否真的切了。 */
function healProxyNode() {
  const sock = clashSocketPath();
  if (sock === null) return false;
  try {
    const raw = execSync(`curl -sS -m 8 --unix-socket "${sock}" http://localhost/proxies`, {
      encoding: 'utf-8',
      timeout: 12000,
    });
    const group = JSON.parse(raw).proxies?.[CLASH_SELECTOR_GROUP];
    if (group === undefined) return false;
    if (group.now === CLASH_AUTO_GROUP) return false; // 已经是自动选择，没啥可切的
    const encoded = encodeURIComponent(CLASH_SELECTOR_GROUP);
    execSync(
      `curl -sS -m 8 --unix-socket "${sock}" -X PUT ` +
        `"http://localhost/proxies/${encoded}" -H 'Content-Type: application/json' ` +
        `-d '{"name":"${CLASH_AUTO_GROUP}"}' -o /dev/null`,
      { encoding: 'utf-8', timeout: 12000 },
    );
    console.log(`🔀 Clash 节点从「${group.now}」切到「${CLASH_AUTO_GROUP}」`);
    return true;
  } catch {
    return false;
  }
}

function fetchRemoteMain(timeoutMs) {
  const strategies = [
    `git fetch "${PUSH_SSH_URL}" main:refs/remotes/origin/main`,
    `git ${HTTP_PROXY_ARGS} -c http.version=HTTP/1.1 fetch "${PUSH_HTTPS_URL}" main:refs/remotes/origin/main`,
  ];
  let lastErr;
  for (const cmd of strategies) {
    if (remainingMs() < 15000) throw new Error('fetch 跳过：总预算不足');
    try {
      execSync(cmd, {
        cwd: SITE_DIR,
        encoding: 'utf-8',
        timeout: Math.min(timeoutMs, remainingMs() - 5000),
        stdio: 'pipe',
        env: GIT_ENV,
      });
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function gitPush() {
  // ---- 1. 有新增内容就提交 ----
  try {
    execSync(`git add "${filepath}"`, { cwd: SITE_DIR, stdio: 'pipe', env: GIT_ENV });
    const staged = execSync('git diff --cached --shortstat 2>&1', { cwd: SITE_DIR, encoding: 'utf-8', env: GIT_ENV });
    if (staged.trim()) {
      execSync(`git commit -m "daily: AI 每日快讯 ${todayStr}"`, { cwd: SITE_DIR, stdio: 'pipe', env: GIT_ENV });
      console.log(`📦 已提交: ${filename}`);
    } else {
      console.log('ℹ️ 没有新变更需要提交');
    }
  } catch (e) {
    console.error('❌ Git 提交失败:', e.message.split('\n')[0]);
    process.exit(1);
  }

  // ---- 2. 推送：本地可能还留着上次写完却没推上去的提交 ----
  for (let attempt = 1; attempt <= PUSH_MAX_ATTEMPTS; attempt += 1) {
    if (remainingMs() < 40000) {
      console.error('⏳ 预算不足，放弃本轮推送（下个定时任务会自愈补推）');
      break;
    }
    try {
      const out = execSync('git push origin main', {
        cwd: SITE_DIR,
        encoding: 'utf-8',
        timeout: Math.min(45000, remainingMs() - 15000),
        env: GIT_ENV,
      });
      if (/Everything up-to-date/i.test(out)) {
        console.log('✅ 远端已是最新，无需推送');
      } else {
        console.log(attempt === 1 ? '📤 已推送到 GitHub' : `📤 rebase 后推送成功（第 ${attempt} 次）`);
      }
      return;
    } catch (e) {
      console.error(`🔄 推送第 ${attempt}/${PUSH_MAX_ATTEMPTS} 次失败: ${e.message.split('\n')[0]}`);
      // 若是「代理节点挂了」这类连接失败，先自动切节点再重试
      if (/Connection closed|UNKNOWN port|Could not read from remote/i.test(e.message)) {
        healProxyNode();
      }
      try {
        fetchRemoteMain(30000);
        // partial clone（blob:none）需要懒加载对象，rebase 可能比普通仓库慢
        execSync('git rebase origin/main', {
          cwd: SITE_DIR,
          encoding: 'utf-8',
          timeout: Math.min(60000, remainingMs() - 15000),
          stdio: 'pipe',
          env: GIT_ENV,
        });
      } catch (e2) {
        // 清掉半途的 rebase，避免下次 push 永远卡在 rebase-merge 状态
        try { execSync('git rebase --abort', { cwd: SITE_DIR, stdio: 'pipe', env: GIT_ENV }); } catch {}
        console.error(`❌ fetch/rebase 失败: ${e2.message.split('\n')[0]}`);
      }
      // 避免连续建 SSH 连接被限流
      if (attempt < PUSH_MAX_ATTEMPTS && remainingMs() > 45000) {
        execSync('sleep 2', { cwd: SITE_DIR, stdio: 'pipe' });
      }
    }
  }

  // 不再静默：文章已落盘但没推上 GitHub，必须让定时任务标记失败
  console.error('❌ Git 推送失败：文章已在本地生成但未推送到 GitHub');
  process.exit(1);
}

// ============ 主流程 ============

async function main() {
  console.log(`📰 AIHOT 每日快讯 — ${todayStr}\n`);

  // 检查今天是否已有文章
  if (existsSync(filepath)) {
    console.log(`✅ 今天文章已存在: ${filename}，跳过生成`);
    // 上次可能写完却没推上去，补一次幂等推送，避免整天漏发
    gitPush();
    process.exit(0);
  }

  let result;
  try {
    result = await fetchDaily();
  } catch (e) {
    console.error(`⚠️ daily API 失败: ${e.message}`);
    try {
      result = await fetchItems24h();
    } catch (e2) {
      console.error(`⚠️ items API 也失败: ${e2.message}`);
      console.log('🚫 AIHOT 不可达，跳过本次（退出码 1，让定时任务报错可见）');
      process.exit(1);
    }
  }

  // 解析数据
  const sections = result.source === 'daily'
    ? parseDaily(result.data)
    : parseItems(result.data);

  const totalItems = Object.values(sections).flat().length;
  if (totalItems === 0) {
    console.log('🚫 AIHOT 返回数据为空，跳过本次');
    process.exit(0);
  }

  // 格式化
  const markdown = formatBlog(sections, result.source);

  // 写文件
  writeFileSync(filepath, markdown, 'utf-8');
  console.log(`✅ 已写入: ${filename}`);

  // Git 推送
  gitPush();

  console.log(`\n📊 汇总：${totalItems} 条，数据来源 ${result.source}`);
}

main().catch(e => {
  console.error('❌ 未预期错误:', e.message);
  process.exit(0); // 兜底：任何错误都不报错
});
