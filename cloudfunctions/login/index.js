const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()

// 新用户赠送的测试币（单位：分）
const INIT_GRANT = 10000

// 首次调用时集合可能还不存在，先确保存在
async function ensureCollections() {
  const names = ['users', 'wallets', 'wallet_logs']
  for (const name of names) {
    try {
      await db.createCollection(name)
    } catch (e) {
      // 已存在会报 -501001，忽略
    }
  }
}

function publicUser(u) {
  return {
    _id: u._id,
    nickName: u.nickName || '',
    avatar: u.avatar || '',
    phone: u.phone || '',
    cityCode: u.cityCode || '',
    role: u.role || 'user',
    riderStatus: u.riderStatus || 'none',
    credit: typeof u.credit === 'number' ? u.credit : 100,
    status: u.status || 'active'
  }
}

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()
  if (!OPENID) {
    return { code: 401, msg: '未获取到 OPENID，请在小程序内调用' }
  }

  await ensureCollections()

  const users = db.collection('users')
  const wallets = db.collection('wallets')
  const logs = db.collection('wallet_logs')

  const found = await users.where({ _openid: OPENID }).limit(1).get()
  let user
  let isNew = false

  if (found.data.length) {
    user = found.data[0]
    await users.doc(user._id).update({ data: { lastLoginAt: db.serverDate() } })
  } else {
    isNew = true
    const doc = {
      _openid: OPENID,
      nickName: '',
      avatar: '',
      phone: '',
      cityCode: '',
      defaultAddress: null,
      role: 'user',
      riderStatus: 'none',
      credit: 100,
      status: 'active',
      createdAt: db.serverDate(),
      lastLoginAt: db.serverDate()
    }
    const res = await users.add({ data: doc })
    user = Object.assign({ _id: res._id }, doc)
  }

  // 钱包文档 id 直接用 openid，事务里可以 doc(id) 直接命中
  let wallet = null
  try {
    const w = await wallets.doc(OPENID).get()
    wallet = w.data
  } catch (e) {
    const data = {
      available: INIT_GRANT,
      frozen: 0,
      income: 0,
      version: 0,
      createdAt: db.serverDate(),
      updatedAt: db.serverDate()
    }
    await wallets.doc(OPENID).set({ data })

    const bizKey = `${OPENID}:grant:init`
    await logs.doc(bizKey).set({
      data: {
        bizKey,
        openid: OPENID,
        type: 'grant',
        amount: INIT_GRANT,
        orderId: '',
        balanceAfter: INIT_GRANT,
        channel: 'mock',
        createdAt: db.serverDate()
      }
    })

    wallet = Object.assign({ available: INIT_GRANT, frozen: 0, income: 0 }, data)
  }

  return {
    code: 0,
    data: {
      openid: OPENID,
      user: publicUser(user),
      wallet: {
        available: wallet.available || 0,
        frozen: wallet.frozen || 0,
        income: wallet.income || 0
      },
      isNew
    }
  }
}
