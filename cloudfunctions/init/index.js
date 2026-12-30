const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()

const COLLECTIONS = [
  'users',
  'orders',
  'order_logs',
  'wallets',
  'wallet_logs',
  'cities',
  'pricing_rules',
  'riders',
  'reviews',
  'risks'
]

// 示例城市（后续在管理端维护）
const CITIES = [
  {
    _id: '110105',
    adcode: '110105',
    name: '北京市朝阳区',
    province: '北京',
    status: 'open',
    center: db.Geo.Point(116.4864, 39.9482),
    defaultRadius: 3000,
    coverRadius: 30000,
    pricingKey: 'default'
  },
  {
    _id: '310115',
    adcode: '310115',
    name: '上海市浦东新区',
    province: '上海',
    status: 'open',
    center: db.Geo.Point(121.5447, 31.2216),
    defaultRadius: 3000,
    coverRadius: 30000,
    pricingKey: 'default'
  },
  {
    _id: '440305',
    adcode: '440305',
    name: '深圳市南山区',
    province: '广东',
    status: 'open',
    center: db.Geo.Point(113.9305, 22.5333),
    defaultRadius: 3000,
    coverRadius: 30000,
    pricingKey: 'default'
  }
]

const PRICING = [
  {
    _id: 'default',
    name: '默认计价',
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
]

async function ensureCollection(name) {
  try {
    await db.createCollection(name)
    return 'created'
  } catch (e) {
    const msg = String((e && e.message) || e)
    if (msg.indexOf('-501001') >= 0 || msg.indexOf('already exist') >= 0) return 'exists'
    return 'error: ' + msg
  }
}

// 幂等写入种子数据
// 注意：doc(id).set() 的 data 里不能带 _id，否则报
// `-501007 invalid parameters. 不能更新_id的值`
async function seed(collection, docs) {
  const col = db.collection(collection)
  let added = 0
  let skipped = 0
  const errors = []

  for (const doc of docs) {
    const data = Object.assign({}, doc)
    const id = data._id
    delete data._id

    // 兼容两种行为：文档不存在时有的版本抛错，有的返回空 data
    let exists = false
    try {
      const got = await col.doc(id).get()
      exists = !!(got && got.data && Object.keys(got.data).length)
    } catch (e) {
      exists = false
    }

    if (exists) {
      skipped += 1
      continue
    }

    try {
      await col.doc(id).set({ data })
      added += 1
    } catch (e) {
      errors.push(`${collection}/${id}: ${(e && e.message) || e}`)
    }
  }

  return { added, skipped, errors }
}

exports.main = async () => {
  const collections = []
  for (const name of COLLECTIONS) {
    collections.push({ name, status: await ensureCollection(name) })
  }

  const pricing = await seed('pricing_rules', PRICING)
  const cities = await seed('cities', CITIES)

  return {
    code: 0,
    data: {
      collections,
      created: collections.filter((c) => c.status === 'created').length,
      existed: collections.filter((c) => c.status === 'exists').length,
      failed: collections.filter((c) => c.status.indexOf('error') === 0),
      seeds: { cities: cities.added, pricingRules: pricing.added },
      seedSkipped: { cities: cities.skipped, pricingRules: pricing.skipped },
      seedErrors: [].concat(pricing.errors, cities.errors)
    }
  }
}
