const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  REMOTE_CATALOG_URLS, buildDynamicCatalog, fetchRemoteCatalogFrom, loadLiveCatalog, mergeCatalogs,
  normalizeRemoteCatalog, parseContractNotice, refreshLiveCatalog,
} = require("../src/main/livecatalog");

const REMOTE_BODY = {
  version: 1,
  pools: [{ id: 30009, name: "羊群安息处" }],
  cards: [{ id: 13001057, name: "献祭日", character: "替罪羊", rarity: 6 }],
};

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// 按 host 路由的假 fetch：值为函数则调用，Error 则抛出，否则当 JSON 返回。
function routedFetch(routes) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const host = new URL(url).host;
    const route = routes[host];
    if (route === undefined) throw new Error(`unexpected host ${host}`);
    if (route instanceof Error) throw route;
    return typeof route === "function" ? route(url) : jsonResponse(route);
  };
  impl.calls = calls;
  return impl;
}

async function tempCachePath(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nf-livecatalog-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, "live-catalog.json");
}

test("从官方限定契约公告提取池名与六星风格", () => {
  assert.deepEqual(parseContractNotice({
    noticeName: "「隐秘的归属」限时契约",
    noticeContent: "<p>活动限定6星风格「杯中藏锋&middot;某某人」召唤概率提升。</p>",
  }), {
    kind: "limited", poolName: "隐秘的归属",
    name: "杯中藏锋", character: "某某人", rarity: 6,
  });
});

test("从官方遴选公告提取主题与六星风格", () => {
  assert.deepEqual(parseContractNotice({
    noticeName: "「遴选契约」限时开启",
    noticeContent: "<p>本期主题为「天才不必孑立」。常驻6星风格「科技部长&middot;提线人」召唤概率提升。</p>",
  }), {
    kind: "selection", poolName: "天才不必孑立",
    name: "科技部长", character: "提线人", rarity: 6,
  });
});

test("用游戏协议的关联 ID 与官方公告合成动态目录", () => {
  const catalog = buildDynamicCatalog({ poolSnapshot: [
    { poolId: 30006, relatedItemId: 13001099 },
    { poolId: 20010, relatedItemId: 13001098 },
  ] }, [
    { kind: "limited", poolName: "隐秘的归属", name: "杯中藏锋", character: "某某人", rarity: 6 },
    { kind: "selection", poolName: "天才不必孑立", name: "科技部长", character: "提线人", rarity: 6 },
  ]);
  assert.deepEqual(catalog.pools, [
    { id: 30006, name: "隐秘的归属", source: "official-notice" },
    { id: 20010, name: "天才不必孑立", source: "official-notice" },
  ]);
  assert.equal(catalog.cards[0].id, 13001099);
  assert.equal(catalog.cards[1].id, 13001098);
  assert.equal(catalog.resolutions[0].idSource, "game-protocol");
});

test("目录帧缺席时只对唯一未知结果做无歧义映射", () => {
  const notices = [{
    kind: "limited", poolName: "隐秘的归属",
    name: "杯中藏锋", character: "某某人", rarity: 6,
  }];
  const catalog = buildDynamicCatalog({
    records: [{ poolId: 30006, resultId: 13001029 }, { poolId: 30006, resultId: 13001028 }],
    knownCardIds: [13001028],
  }, notices);
  assert.equal(catalog.pools[0].id, 30006);
  assert.equal(catalog.cards[0].id, 13001029);
  assert.equal(catalog.resolutions[0].idSource, "unique-unknown-fallback");

  const ambiguous = buildDynamicCatalog({
    records: [{ poolId: 30006, resultId: 13001029 }, { poolId: 30006, resultId: 13001030 }],
    knownCardIds: [],
  }, notices);
  assert.equal(ambiguous.cards.length, 0);
});

test("远程目录严校验并标记来源", () => {
  const catalog = normalizeRemoteCatalog({
    version: 1,
    pools: [{ id: 30006, name: "隐秘的归属" }],
    cards: [{ id: 13001029, name: "杯中藏锋", character: "某某人", rarity: 6 }],
  });
  assert.equal(catalog.cards[0].source, "remote-catalog");
  assert.throws(() => normalizeRemoteCatalog({ version: 1, pools: [], cards: [{ id: "x" }] }), /非法条目/);
});

test("实时目录优先覆盖远程目录，远程目录覆盖旧缓存", () => {
  const merged = mergeCatalogs(
    { pools: [{ id: 30006, name: "旧缓存" }], cards: [] },
    { pools: [{ id: 30006, name: "远程" }], cards: [{ id: 1, name: "远程卡" }] },
    { pools: [{ id: 30006, name: "官方实时" }], cards: [] },
  );
  assert.equal(merged.pools[0].name, "官方实时");
  assert.equal(merged.cards[0].name, "远程卡");
});

test("在线表首选 GitHub Raw，失败时回落 jsDelivr 镜像", async () => {
  assert.equal(new URL(REMOTE_CATALOG_URLS[0]).host, "raw.githubusercontent.com");
  assert.equal(new URL(REMOTE_CATALOG_URLS[1]).host, "cdn.jsdelivr.net");
  const fetchImpl = routedFetch({
    "raw.githubusercontent.com": new Error("ECONNRESET"),
    "cdn.jsdelivr.net": REMOTE_BODY,
  });
  const { catalog, url } = await fetchRemoteCatalogFrom(REMOTE_CATALOG_URLS, fetchImpl);
  assert.equal(url, REMOTE_CATALOG_URLS[1]);
  assert.equal(catalog.pools[0].name, "羊群安息处");
  assert.deepEqual(fetchImpl.calls, REMOTE_CATALOG_URLS);
});

test("GitHub Raw 可用时不去碰镜像；镜像返回坏数据也算失败并写明两处原因", async () => {
  const ok = routedFetch({ "raw.githubusercontent.com": REMOTE_BODY });
  assert.equal((await fetchRemoteCatalogFrom(REMOTE_CATALOG_URLS, ok)).url, REMOTE_CATALOG_URLS[0]);
  assert.equal(ok.calls.length, 1);

  const bad = routedFetch({
    "raw.githubusercontent.com": () => jsonResponse(null, 503),
    "cdn.jsdelivr.net": { version: 2, pools: [], cards: [] },
  });
  await assert.rejects(fetchRemoteCatalogFrom(REMOTE_CATALOG_URLS, bad),
    (error) => /raw\.githubusercontent\.com: .*503/.test(error.message) && /cdn\.jsdelivr\.net: 远程目录格式无效/.test(error.message));
});

test("没有游戏日志时在线表照样合并落盘，不再被公告一路连带丢掉", async (t) => {
  const cachePath = await tempCachePath(t);
  const catalog = await refreshLiveCatalog({
    logPath: path.join(path.dirname(cachePath), "missing-Player.log"),
    poolSnapshot: [], records: [], knownCardIds: [], cachePath,
    fetchImpl: routedFetch({ "raw.githubusercontent.com": REMOTE_BODY }),
  });
  assert.equal(catalog.remoteStatus, "ok");
  assert.match(catalog.noticeStatus, /^skipped/);
  const saved = await loadLiveCatalog(cachePath);
  assert.equal(saved.pools.find((pool) => pool.id === 30009)?.name, "羊群安息处");
  assert.equal(saved.cards.find((card) => card.id === 13001057)?.character, "替罪羊");
});

test("公告服务报错时在线表照样落盘，状态里写明公告失败", async (t) => {
  const cachePath = await tempCachePath(t);
  const logPath = path.join(path.dirname(cachePath), "Player.log");
  await fs.writeFile(logPath, "x https://noticemgr.happymaker.com.cn//noticeinfo/v5/getNoticeInfo.json?a=1&amp;b=2 y\n");
  const catalog = await refreshLiveCatalog({
    logPath, poolSnapshot: [], records: [], knownCardIds: [], cachePath,
    fetchImpl: routedFetch({
      "raw.githubusercontent.com": new Error("ECONNRESET"),
      "cdn.jsdelivr.net": REMOTE_BODY,
      "noticemgr.happymaker.com.cn": () => jsonResponse(null, 500),
    }),
  });
  assert.equal(catalog.remoteCatalogUrl, REMOTE_CATALOG_URLS[1]);
  assert.match(catalog.noticeStatus, /^failed: .*500/);
  assert.equal((await loadLiveCatalog(cachePath)).cards.find((card) => card.id === 13001057)?.name, "献祭日");
});

test("两路都失败时保留旧缓存，不写坏文件", async (t) => {
  const cachePath = await tempCachePath(t);
  await fs.writeFile(cachePath, JSON.stringify({ pools: [{ id: 30008, name: "幸福无罪论" }], cards: [{ id: 13001062, name: "终身监护人", character: "监狱长", rarity: 6 }] }));
  const catalog = await refreshLiveCatalog({
    logPath: null, poolSnapshot: [], records: [], knownCardIds: [], cachePath,
    fetchImpl: routedFetch({ "raw.githubusercontent.com": new Error("down"), "cdn.jsdelivr.net": new Error("down") }),
  });
  assert.match(catalog.remoteStatus, /^fallback-cache: raw\.githubusercontent\.com: down; cdn\.jsdelivr\.net: down/);
  assert.equal(catalog.remoteCatalogUrl, null);
  assert.equal((await loadLiveCatalog(cachePath)).pools[0].name, "幸福无罪论");
});

test("公告没跑成时沿用上次的解析收据，不拿空数组盖掉", async (t) => {
  const cachePath = await tempCachePath(t);
  const receipt = [{ kind: "limited", poolId: 30009, resultId: 13001057, idSource: "game-protocol" }];
  await fs.writeFile(cachePath, JSON.stringify({ pools: [], cards: [{ id: 1, name: "x", character: "y", rarity: 4 }], resolutions: receipt }));
  const catalog = await refreshLiveCatalog({
    logPath: null, poolSnapshot: [], records: [], knownCardIds: [], cachePath,
    fetchImpl: routedFetch({ "raw.githubusercontent.com": REMOTE_BODY }),
  });
  assert.deepEqual(catalog.resolutions, receipt);
  assert.deepEqual((await loadLiveCatalog(cachePath)).resolutions, receipt);
});

test("游戏日志读不了（不是不存在）时如实记为公告失败，不装成没有公告地址", async (t) => {
  const cachePath = await tempCachePath(t);
  const catalog = await refreshLiveCatalog({
    logPath: path.dirname(cachePath), // 目录：readFile 报 EISDIR
    poolSnapshot: [], records: [], knownCardIds: [], cachePath,
    fetchImpl: routedFetch({ "raw.githubusercontent.com": REMOTE_BODY }),
  });
  assert.match(catalog.noticeStatus, /^failed: .*EISDIR/);
});
