const fs = require("node:fs/promises");
const path = require("node:path");

const NOTICE_URL_PATTERN = /https:\/\/noticemgr\.happymaker\.com\.cn\/+noticeinfo\/v5\/getNoticeInfo\.json\?[^\s"']+/g;
const REMOTE_CATALOG_URL = "https://raw.githubusercontent.com/MILImusic/nightfall-gacha-export/main/src/data/remote-catalog.json";
// GitHub raw 在部分国内网络连不上，按顺序回落到 jsDelivr 镜像（同一份文件，镜像可能晚几小时）。
// 单源超时比公告短：被黑洞的网络里不至于让「获取全部记录」多卡半分钟。
const REMOTE_CATALOG_TIMEOUT_MS = 8000;
const REMOTE_CATALOG_URLS = [
  REMOTE_CATALOG_URL,
  "https://cdn.jsdelivr.net/gh/MILImusic/nightfall-gacha-export@main/src/data/remote-catalog.json",
];

function plainText(html = "") {
  return String(html)
    .replace(/<[^>]*>/g, " ")
    .replaceAll("&middot;", "·")
    .replaceAll("&ldquo;", "“")
    .replaceAll("&rdquo;", "”")
    .replaceAll("&mdash;", "—")
    .replaceAll("&hellip;", "…")
    .replaceAll("&nbsp;", " ")
    .replace(/\s+/g, " ")
    .trim();
}

function splitStyle(value) {
  const [name, ...rest] = value.split("·");
  return { name: name.trim(), character: rest.join("·").trim() || null };
}

function parseContractNotice(notice) {
  const title = String(notice.noticeName ?? "");
  const text = plainText(notice.noticeContent);
  if (title.includes("遴选契约")) {
    const poolName = text.match(/本期主题为[「“]([^」”]+)[」”]/)?.[1];
    const style = text.match(/常驻6星风格[「“]([^」”]+)[」”]/)?.[1];
    return poolName && style ? { kind: "selection", poolName, ...splitStyle(style), rarity: 6 } : null;
  }
  const poolName = title.match(/「([^」]+)」限时契约/)?.[1];
  const style = text.match(/限定6星风格[「“]([^」”]+)[」”]/)?.[1];
  return poolName && style ? { kind: "limited", poolName, ...splitStyle(style), rarity: 6 } : null;
}

function inNamespace(kind, value) {
  const id = Number(value);
  return kind === "limited" ? id >= 30000 && id < 40000 : id >= 20002 && id < 30000;
}

function buildDynamicCatalog({ poolSnapshot = [], records = [], knownCardIds = [] }, notices) {
  const result = { pools: [], cards: [], resolutions: [] };
  const known = new Set(knownCardIds.map(Number));
  for (const kind of ["limited", "selection"]) {
    const notice = notices.find((item) => item?.kind === kind);
    if (!notice) continue;
    const candidates = poolSnapshot.filter((item) => inNamespace(kind, item.poolId));
    const recordPoolIds = records.filter((item) => inNamespace(kind, item.poolId)).map((item) => Number(item.poolId));
    const poolId = Math.max(0, ...candidates.map((item) => Number(item.poolId)), ...recordPoolIds);
    if (!poolId) continue;
    const pool = candidates.find((item) => Number(item.poolId) === poolId);
    let resultId = Number(pool?.relatedItemId) || 0;
    let idSource = resultId ? "game-protocol" : null;
    // 某些客户端不会在本次接管后重发 0x000c0b。仅当新池里恰好只有一个
    // 静态表未见过的结果 ID 时，才能无歧义地把公告六星与它对应；否则宁可待识别。
    if (!resultId) {
      const unknown = [...new Set(records
        .filter((item) => Number(item.poolId) === poolId && !known.has(Number(item.resultId)))
        .map((item) => Number(item.resultId)))];
      if (unknown.length === 1) {
        resultId = unknown[0];
        idSource = "unique-unknown-fallback";
      }
    }
    result.pools.push({ id: poolId, name: notice.poolName, source: "official-notice" });
    if (!resultId) continue;
    result.cards.push({
      id: resultId, name: notice.name, character: notice.character,
      rarity: notice.rarity, source: `official-notice+${idSource}`,
    });
    result.resolutions.push({ kind, poolId, resultId, idSource });
  }
  return result;
}

async function noticeUrlFromLog(logPath) {
  let content;
  try { content = await fs.readFile(logPath, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  return [...content.matchAll(NOTICE_URL_PATTERN)].at(-1)?.[0]?.replaceAll("&amp;", "&") ?? null;
}

async function fetchJson(url, fetchImpl = fetch, timeoutMs = 15000) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`${new URL(url).host} 返回 HTTP ${response.status}`);
  return response.json();
}

function normalizeRemoteCatalog(value) {
  if (value?.version !== 1 || !Array.isArray(value.pools) || !Array.isArray(value.cards)) {
    throw new Error("远程目录格式无效");
  }
  const pools = value.pools.map((item) => ({ id: Number(item.id), name: String(item.name ?? "").trim(), source: "remote-catalog" }));
  const cards = value.cards.map((item) => ({
    id: Number(item.id), name: String(item.name ?? "").trim(),
    character: String(item.character ?? "").trim(), rarity: Number(item.rarity), source: "remote-catalog",
  }));
  if (pools.some((item) => !Number.isSafeInteger(item.id) || item.id <= 0 || !item.name) ||
      cards.some((item) => !Number.isSafeInteger(item.id) || item.id <= 0 || !item.name || !item.character || ![4, 5, 6].includes(item.rarity))) {
    throw new Error("远程目录含非法条目");
  }
  return { pools, cards };
}

function mergeCatalogs(...catalogs) {
  const pools = new Map();
  const cards = new Map();
  for (const catalog of catalogs) {
    for (const item of catalog?.pools ?? []) pools.set(Number(item.id), item);
    for (const item of catalog?.cards ?? []) cards.set(Number(item.id), item);
  }
  return { pools: [...pools.values()], cards: [...cards.values()] };
}

async function fetchRemoteCatalogFrom(urls, fetchImpl = fetch) {
  const errors = [];
  for (const url of urls) {
    try {
      return { catalog: normalizeRemoteCatalog(await fetchJson(url, fetchImpl, REMOTE_CATALOG_TIMEOUT_MS)), url };
    } catch (error) {
      errors.push(`${new URL(url).host}: ${error.message}`);
    }
  }
  throw new Error(errors.join("; "));
}

async function fetchRemoteCatalog(fetchImpl = fetch) {
  return (await fetchRemoteCatalogFrom(REMOTE_CATALOG_URLS, fetchImpl)).catalog;
}

async function fetchNoticeCatalog({ logPath, poolSnapshot, records, knownCardIds, fetchImpl }) {
  const listUrl = logPath ? await noticeUrlFromLog(logPath) : null;
  if (!listUrl) return { dynamic: { pools: [], cards: [], resolutions: [] }, listUrl: null, noticeStatus: "skipped: 游戏日志里没有公告地址" };
  const list = await fetchJson(listUrl, fetchImpl);
  const entries = Object.values(list?.data?.value ?? {}).flat()
    .filter((item) => item?.title?.includes("限时契约") || item?.title?.includes("遴选契约"));
  const notices = [];
  for (const entry of entries) {
    const detailUrl = `https://noticemgr.happymaker.com.cn/noticeinfo/v4/queryNoticeInfo.json?id=${entry.id}&langCode=zh-CN&version=0`;
    notices.push(parseContractNotice((await fetchJson(detailUrl, fetchImpl))?.data?.value));
  }
  return { dynamic: buildDynamicCatalog({ poolSnapshot, records, knownCardIds }, notices), listUrl, noticeStatus: "ok" };
}

async function refreshLiveCatalog({ logPath, poolSnapshot, records, knownCardIds, cachePath, fetchImpl = fetch }) {
  const cached = await loadLiveCatalog(cachePath);
  let remote = { pools: [], cards: [] };
  let remoteStatus = "ok";
  let remoteCatalogUrl = null;
  try { ({ catalog: remote, url: remoteCatalogUrl } = await fetchRemoteCatalogFrom(REMOTE_CATALOG_URLS, fetchImpl)); }
  catch (error) { remoteStatus = `fallback-cache: ${error.message}`; }
  // 公告这一路失败（没起过游戏、公告服务出错）不再连带丢掉刚拉到的在线表：照样合并落盘。
  let notice;
  try { notice = await fetchNoticeCatalog({ logPath, poolSnapshot, records, knownCardIds, fetchImpl }); }
  catch (error) { notice = { dynamic: { pools: [], cards: [], resolutions: [] }, listUrl: null, noticeStatus: `failed: ${error.message}` }; }
  const { dynamic, listUrl, noticeStatus } = notice;
  const catalog = {
    ...mergeCatalogs(cached, remote, dynamic),
    // 公告这次没跑成时沿用上次的解析收据，不拿空数组盖掉。
    resolutions: noticeStatus === "ok" ? dynamic.resolutions : (cached.resolutions ?? []),
    updatedAt: new Date().toISOString(), listUrl: listUrl ?? cached.listUrl ?? null,
    remoteCatalogUrl, remoteStatus, noticeStatus,
  };
  if (catalog.cards.length) {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(`${cachePath}.tmp`, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
    await fs.rename(`${cachePath}.tmp`, cachePath);
  }
  return catalog;
}

async function loadLiveCatalog(cachePath) {
  try {
    const value = JSON.parse(await fs.readFile(cachePath, "utf8"));
    return Array.isArray(value?.pools) && Array.isArray(value?.cards) ? value : { pools: [], cards: [] };
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return { pools: [], cards: [] };
    throw error;
  }
}

module.exports = {
  REMOTE_CATALOG_URL, REMOTE_CATALOG_URLS, buildDynamicCatalog, fetchRemoteCatalog, fetchRemoteCatalogFrom, loadLiveCatalog, mergeCatalogs,
  normalizeRemoteCatalog, noticeUrlFromLog, parseContractNotice, plainText, refreshLiveCatalog,
};
