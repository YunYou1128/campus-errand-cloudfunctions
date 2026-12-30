// 计价与城市匹配
// 设计要点：
// 1. 距离一律服务端算（Haversine），绝不采信前端传来的 distance/price
// 2. 先由坐标匹配城市白名单，再用城市的 pricingKey 取计价模板 -> 全国不同城市可差异化定价
// 3. 云函数运行时是 UTC，任何“几点到几点加价”的判断都必须先转北京时间

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()

const EARTH_R = 6371000
const DEFAULT_COVER_RADIUS = 30000 // 城市覆盖半径：判断坐标属于哪个城市，与「接单半径」不是一回事
const MAX_CITIES_SCAN = 200

// 体验期开关：坐标不在任何已开通城市范围内时，自动开一个「体验服务区」。
//
// 为什么要这么做：城市白名单原本是为了「全国开放 ≠ 全国有运力」的灰度控制，
// 但体验用户散落在全国各地，不在北上广深就直接下不了单，体验版等于不能用。
// 自动开通保留了 cityCode 这一层防跨城逻辑（骑手仍必须在同一城市、同一半径内），
// 只是把「谁有资格开城市」从人工审批改成先到先得。正式运营前应改为 false。
const AUTO_OPEN_CITY = true
const MAX_AUTO_CITIES = 300 // 上限，防止有人拿坐标刷库
const AUTO_CITY_NAME = '体验服务区'

/* ---------------- 基础工具 ---------------- */

function num(v, d) {
  const n = Number(v)
  return isFinite(n) ? n : d
}

function toRad(d) {
  return (d * Math.PI) / 180
}

/**
 * 传入的坐标兼容三种写法，统一成 {lng, lat}
 * - {lng, lat}
 * - {longitude, latitude}          wx.chooseLocation 的原始返回
 * - {type:'Point', coordinates:[lng,lat]}  数据库 Geo.Point
 */
function normPoint(p) {
  if (!p) return null
  if (Array.isArray(p.coordinates) && p.coordinates.length >= 2) {
    return { lng: Number(p.coordinates[0]), lat: Number(p.coordinates[1]) }
  }
  if (p.lng != null && p.lat != null) {
    return { lng: Number(p.lng), lat: Number(p.lat) }
  }
  if (p.longitude != null && p.latitude != null) {
    return { lng: Number(p.longitude), lat: Number(p.latitude) }
  }
  return null
}

function validPoint(p) {
  return (
    !!p &&
    isFinite(p.lng) &&
    isFinite(p.lat) &&
    Math.abs(p.lng) <= 180 &&
    Math.abs(p.lat) <= 90
  )
}

// 球面距离，返回米（整数）。几百公里内误差可忽略，跑腿场景足够
function haversine(a, b) {
  if (!a || !b) return 0
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const s1 = Math.sin(dLat / 2)
  const s2 = Math.sin(dLng / 2)
  const h = s1 * s1 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * s2 * s2
  return Math.round(2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h))))
}

// 北京时间的“小时（含小数）”。云函数是 UTC，必须手动 +8
function cstHour() {
  const t = new Date()
  const h = (t.getUTCHours() + 8) % 24
  return h + t.getUTCMinutes() / 60
}

// 区间判断，支持跨零点（如 [22, 6]）
function inRange(h, range) {
  if (!Array.isArray(range) || range.length < 2) return false
  const s = num(range[0], 0)
  const e = num(range[1], 0)
  if (s === e) return false
  return s < e ? h >= s && h < e : h >= s || h < e
}

/* ---------------- 城市匹配 ---------------- */

async function loadOpenCities() {
  const res = await db
    .collection('cities')
    .where({ status: 'open' })
    .limit(MAX_CITIES_SCAN)
    .get()
  return (res && res.data) || []
}

// 命中最近且在覆盖半径内的城市。城市数量不大时线性扫描完全够用，
// 上千个城市再换 geoNear + 2dsphere 索引。
function findCity(cities, point) {
  let best = null
  for (let i = 0; i < cities.length; i += 1) {
    const c = cities[i]
    const center = normPoint(c.center)
    if (!center || !validPoint(center)) continue
    const d = haversine(center, point)
    const cover = num(c.coverRadius, DEFAULT_COVER_RADIUS)
    if (d <= cover && (!best || d < best.distance)) best = { city: c, distance: d }
  }
  return best
}

// 自动开区的城市 id 用坐标取整做键（0.01° 约 1 km），
// 附近的人落在同一个格子里，天然去重，重复 set 同一个 doc 也不会写两条。
function autoCityId(point) {
  return 'auto-' + Math.round(point.lng * 100) + '-' + Math.round(point.lat * 100)
}

/**
 * 给定一批已加载的城市，返回覆盖该坐标的城市；没有就按需自动开一个。
 * @param {object} point  {lng, lat}
 * @param {Array}  cities 已加载的 open 城市列表，避免重复查库
 * @returns {Promise<object|null>} 城市文档，或 null（开关关闭 / 超上限 / 写库失败）
 */
async function ensureCity(point, cities) {
  const hit = findCity(cities || [], point)
  if (hit) return hit.city
  if (!AUTO_OPEN_CITY) return null
  if ((cities || []).length >= MAX_AUTO_CITIES) {
    console.warn('[pricing] 自动开区已达上限', MAX_AUTO_CITIES, '，跳过')
    return null
  }

  const id = autoCityId(point)

  // 先读一次：同一格子反复下单时，读比写便宜
  try {
    const got = await db.collection('cities').doc(id).get()
    if (got && got.data && got.data.name) return got.data
  } catch (e) {
    // 不存在，往下创建
  }

  const data = {
    adcode: id,
    name: AUTO_CITY_NAME,
    province: '内测',
    status: 'open',
    center: db.Geo.Point(point.lng, point.lat),
    defaultRadius: 3000,
    coverRadius: DEFAULT_COVER_RADIUS,
    pricingKey: 'default',
    auto: true,
    updatedAt: db.serverDate()
  }

  try {
    await db.collection('cities').doc(id).set({ data })
  } catch (e) {
    console.error('[pricing] 自动开通服务区失败', e)
    return null
  }

  return Object.assign({ _id: id }, data)
}

async function getRule(pricingKey) {  const key = pricingKey || 'default'
  try {
    const res = await db.collection('pricing_rules').doc(key).get()
    if (res && res.data) return res.data
  } catch (e) {
    // 找不到就回落到 default，再不行用内置兜底，保证永远能出价
  }
  if (key !== 'default') {
    try {
      const res = await db.collection('pricing_rules').doc('default').get()
      if (res && res.data) return res.data
    } catch (e) {}
  }
  return {
    basePrice: 500,
    freeKm: 3,
    perKm: 150,
    freeKg: 2,
    perKg: 100,
    nightSurcharge: 300,
    peakSurcharge: 200,
    minPrice: 500,
    serviceRate: 0.1,
    maxDistance: 10000
  }
}

/* ---------------- 计价 ---------------- */

function calcQuote(rule, distance, weight, hourOverride) {
  const lines = []
  let total = 0

  const base = num(rule.basePrice, 500)
  const freeKm = num(rule.freeKm, 3)
  lines.push({ label: `起步价（含 ${freeKm} km）`, amount: base })
  total += base

  const overMeters = Math.max(0, distance - freeKm * 1000)
  if (overMeters > 0) {
    const km = overMeters / 1000
    const fee = Math.round(km * num(rule.perKm, 150))
    lines.push({ label: `超里程 ${km.toFixed(2)} km`, amount: fee })
    total += fee
  }

  const freeKg = num(rule.freeKg, 2)
  const overKg = Math.max(0, num(weight, 0) - freeKg)
  if (overKg > 0) {
    const fee = Math.round(overKg * num(rule.perKg, 100))
    lines.push({ label: `超重 ${overKg.toFixed(1)} kg`, amount: fee })
    total += fee
  }

  // hourOverride 只给离线测试用，运行时永远取服务器当前北京时间
  const hour = typeof hourOverride === 'number' ? hourOverride : cstHour()

  if (inRange(hour, rule.nightRange || [22, 6])) {
    const fee = num(rule.nightSurcharge, 0)
    if (fee > 0) {
      lines.push({ label: '夜间服务费', amount: fee })
      total += fee
    }
  }

  const peakRanges = rule.peakRanges || [[11, 13], [17, 19]]
  const isPeak = peakRanges.some((r) => inRange(hour, r))
  if (isPeak) {
    const fee = num(rule.peakSurcharge, 0)
    if (fee > 0) {
      lines.push({ label: '高峰时段附加', amount: fee })
      total += fee
    }
  }

  const minPrice = num(rule.minPrice, 0)
  if (total < minPrice) {
    lines.push({ label: '最低消费补足', amount: minPrice - total })
    total = minPrice
  }

  const serviceRate = num(rule.serviceRate, 0)
  const serviceFee = Math.round(total * serviceRate)

  return {
    total,
    lines,
    serviceFee,
    riderIncome: total - serviceFee,
    hour: Math.round(hour * 100) / 100
  }
}

/* ---------------- 动作 ---------------- */

async function handleQuote(event) {
  const from = normPoint(event.from)
  const to = normPoint(event.to)

  if (!validPoint(from)) return { code: 400, msg: '取件坐标不合法' }
  if (!validPoint(to)) return { code: 400, msg: '送达坐标不合法' }

  const distance = haversine(from, to)
  if (distance < 20) return { code: 400, msg: '取送地址距离过近，请重新选择' }

  const weight = Math.max(0, num(event.weight, 1))

  const cities = await loadOpenCities()
  let hit = findCity(cities, from)

  // 没有任何城市覆盖取件点 -> 按需开一个体验服务区（开关见文件顶部）
  if (!hit) {
    const opened = await ensureCity(from, cities)
    if (opened) hit = { city: opened, distance: 0 }
  }

  // 送达点先在已加载的城市里找；找不到再看刚开的那个（覆盖半径 30 km 足够）
  let hitTo = findCity(cities, to)
  if (!hitTo && hit) hitTo = findCity([hit.city], to)

  const city = hit ? hit.city : null
  const cityOpen = !!city
  const crossCity = !!(hit && hitTo && String(hit.city.adcode) !== String(hitTo.city.adcode))

  const rule = await getRule(city ? city.pricingKey : 'default')
  const maxDistance = num(rule.maxDistance, 10000)
  const tooFar = distance > maxDistance

  const quote = calcQuote(rule, distance, weight)

  return {
    code: 0,
    data: {
      distance,
      weight,
      cityOpen,
      crossCity,
      tooFar,
      maxDistance,
      city: city
        ? {
            adcode: city.adcode,
            name: city.name,
            province: city.province || '',
            acceptRadius: num(city.defaultRadius, 3000)
          }
        : null,
      pricingKey: city ? city.pricingKey || 'default' : 'default',
      total: quote.total,
      lines: quote.lines,
      serviceFee: quote.serviceFee,
      riderIncome: quote.riderIncome,
      // 便于排查“为什么加了夜间费”这类问题
      serverHour: quote.hour,
      freeKm: num(rule.freeKm, 3),
      freeKg: num(rule.freeKg, 2),
      canOrder: cityOpen && !crossCity && !tooFar
    }
  }
}

async function handleMatchCity(event) {
  const point = normPoint(event.point || event)
  if (!validPoint(point)) return { code: 400, msg: '坐标不合法' }

  const cities = await loadOpenCities()
  let hit = findCity(cities, point)

  // 骑手先于买家打开大厅时也要有个落脚的城市，否则会卡在「当前区域未开通」。
  // 与 quote 用同一套自动开区逻辑，买卖双方会落进同一个格子。
  if (!hit) {
    const opened = await ensureCity(point, cities)
    if (opened) hit = { city: opened, distance: 0 }
  }

  if (!hit) {
    return {
      code: 0,
      data: { matched: false, city: null, distance: -1, openCityCount: cities.length }
    }
  }

  return {
    code: 0,
    data: {
      matched: true,
      distance: hit.distance,
      openCityCount: cities.length,
      city: {
        adcode: hit.city.adcode,
        name: hit.city.name,
        province: hit.city.province || '',
        acceptRadius: num(hit.city.defaultRadius, 3000),
        pricingKey: hit.city.pricingKey || 'default'
      }
    }
  }
}

async function handleList() {
  const res = await db.collection('cities').limit(MAX_CITIES_SCAN).get()
  return {
    code: 0,
    data: {
      cities: (res.data || []).map((c) => ({
        adcode: c.adcode || c._id,
        name: c.name,
        province: c.province || '',
        status: c.status,
        acceptRadius: num(c.defaultRadius, 3000),
        pricingKey: c.pricingKey || 'default',
        dev: !!c.dev
      }))
    }
  }
}

// 开发期自助开通：把当前定位所在区域登记为一个“已开通城市”，
// 否则人不在北上广深就没法测下单。上线前应关掉。
async function handleOpenHere(event) {
  const point = normPoint(event.point || event)
  if (!validPoint(point)) return { code: 400, msg: '坐标不合法' }

  const id = 'dev-' + Math.round(point.lng * 1000) + '-' + Math.round(point.lat * 1000)
  const name = String(event.name || '').trim() || '本地测试区'

  const data = {
    adcode: id,
    name,
    province: '本地',
    status: 'open',
    center: db.Geo.Point(point.lng, point.lat),
    defaultRadius: 3000,
    coverRadius: DEFAULT_COVER_RADIUS,
    pricingKey: 'default',
    dev: true,
    updatedAt: db.serverDate()
  }

  // doc(id).set() 的 data 不能带 _id
  await db.collection('cities').doc(id).set({ data })

  return { code: 0, data: { adcode: id, name, lng: point.lng, lat: point.lat } }
}

exports.main = async (event) => {
  const action = (event && event.action) || 'quote'
  try {
    if (action === 'quote') return await handleQuote(event)
    if (action === 'matchCity') return await handleMatchCity(event)
    if (action === 'list') return await handleList()
    if (action === 'openHere') return await handleOpenHere(event)
    return { code: 400, msg: '未知的 action: ' + action }
  } catch (e) {
    console.error('[pricing]', action, e)
    return { code: 500, msg: (e && e.message) || '计价服务异常' }
  }
}

// 仅供 scripts/test-pricing.js 离线验证，云函数入口不使用
exports._internal = {
  haversine,
  calcQuote,
  inRange,
  findCity,
  normPoint,
  validPoint,
  autoCityId,
  ensureCity
}
