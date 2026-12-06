const cards = require("../data/cards.json");
const pools = require("../data/pools.json");

const cardById = new Map(cards.map((card) => [card.id, card]));
const poolById = new Map(pools.map((pool) => [pool.id, pool]));

function pityGroupForPool(poolId) {
  const id = Number(poolId);
  if (id >= 30000 && id < 40000) return { id: "limited:directional", name: "限时定向契约（继承）" };
  if (id >= 20002 && id < 30000) return { id: "selection:standard", name: "常驻遴选契约（继承）" };
  if (id === 20001) return { id: "standard", name: "常规契约" };
  if (id >= 10000 && id < 20000) return { id: `starter:${id}`, name: "起始契约" };
  return { id: `pool:${id}`, name: `卡池 ${id}` };
}

function chronology(records) {
  return [...records].sort((a, b) => {
    if (Number.isInteger(a.historyPosition) && Number.isInteger(b.historyPosition)) {
      return b.historyPosition - a.historyPosition;
    }
    return a.timestampMs - b.timestampMs || a.key.localeCompare(b.key);
  });
}

function enrichStore(store, dynamic = {}) {
  const dynamicCards = new Map((dynamic.cards ?? []).map((card) => [Number(card.id), card]));
  const dynamicPools = new Map((dynamic.pools ?? []).map((pool) => [Number(pool.id), pool]));
  // 动态目录（在线表/官方公告）一般优先于内置表；唯独「唯一未知结果」这类推断出来的旧缓存，
  // 碰上内置表已核实的同一 ID 时让位给内置表（离线时旧推断不该盖过新版本的名字）。
  const findCard = (id) => {
    const dyn = dynamicCards.get(Number(id));
    const fixed = cardById.get(Number(id));
    if (dyn && fixed && String(dyn.source ?? "").includes("unique-unknown-fallback")) return fixed;
    return dyn ?? fixed;
  };
  // 池名同理：公告推断的池 ID 取的是「命名空间里最大的那个」，碰上内置表已有的 ID 时以内置表为准；
  // 在线表是人工维护的，仍可更正内置表。
  const findPool = (id) => {
    const dyn = dynamicPools.get(Number(id));
    const fixed = poolById.get(Number(id));
    if (dyn && fixed && dyn.source !== "remote-catalog") return fixed;
    return dyn ?? fixed;
  };
  const metrics = new Map();
  const groups = new Map();
  for (const record of chronology(store.records)) {
    const group = pityGroupForPool(record.poolId);
    const state = groups.get(group.id) ?? { name: group.name, pulls: 0, sinceSix: 0, exact: true };
    state.pulls += 1;
    state.sinceSix += 1;
    state.exact &&= Number.isInteger(record.historyPosition);
    const card = findCard(record.resultId);
    metrics.set(record.key, {
      poolPullNumber: state.pulls,
      sixStarPity: card?.rarity === 6 ? state.sinceSix : null,
      pityGroup: group.id,
      pityGroupName: group.name,
    });
    if (card?.rarity === 6) state.sinceSix = 0;
    groups.set(group.id, state);
  }

  return {
    ...store,
    pityProgress: [...groups.entries()].map(([id, state]) => ({
      id,
      name: state.name,
      pulls: state.pulls,
      currentPity: state.sinceSix,
      exact: state.exact,
      completed: id.startsWith("starter:") && state.pulls >= 30,
    })),
    records: store.records.map((record) => {
      const card = findCard(record.resultId);
      return {
        ...record,
        name: card?.name ?? null,
        character: card?.character ?? null,
        rarity: card?.rarity ?? null,
        poolName: findPool(record.poolId)?.name ?? null,
        metadataKnown: Boolean(card),
        ...metrics.get(record.key),
        exactOrder: Number.isInteger(record.historyPosition),
      };
    }),
  };
}

module.exports = { cards, pools, enrichStore, pityGroupForPool };
