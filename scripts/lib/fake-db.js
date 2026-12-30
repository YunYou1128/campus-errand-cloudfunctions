// 极简内存数据库，模拟云开发数据库里本项目用到的那个子集
// 目的：让云函数能在本地跑起来，验证支付/退款这种「钱」的逻辑
// 支持：collection / doc(id).get|set|update / where().update|get / add / orderBy / skip / limit
// 支持指令：_.inc / _.gte / _.eq

// matchDoc 在模块作用域用到它，所以必须声明在模块作用域（早先放在 createDB 里会 ReferenceError）
const OPS = ['gte', 'eq', 'in', 'neq', 'lt']

function isOp(v) {
  return !!v && typeof v === 'object' && typeof v.__op === 'string'
}

function clone(o) {
  if (o === null || typeof o !== 'object') return o
  if (o instanceof Date) return new Date(o.getTime())
  if (Array.isArray(o)) return o.map(clone)
  const out = {}
  Object.keys(o).forEach((k) => {
    out[k] = clone(o[k])
  })
  return out
}

function matchDoc(doc, cond) {
  if (!cond) return true
  const keys = Object.keys(cond)
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i]
    const c = cond[k]
    if (isOp(c)) {
      if (c.__op === 'gte' && !(doc[k] >= c.v)) return false
      else if (c.__op === 'eq' && doc[k] !== c.v) return false
      else if (c.__op === 'in' && (c.v || []).indexOf(doc[k]) < 0) return false
      else if (c.__op === 'neq' && doc[k] === c.v) return false
      else if (c.__op === 'lt' && !(doc[k] < c.v)) return false
      else if (OPS.indexOf(c.__op) < 0) return false
    } else if (doc[k] !== c) {
      return false
    }
  }
  return true
}

function applyUpdate(doc, data) {
  Object.keys(data).forEach((k) => {
    const v = data[k]
    if (isOp(v) && v.__op === 'inc') {
      doc[k] = (typeof doc[k] === 'number' ? doc[k] : 0) + v.v
    } else {
      doc[k] = clone(v)
    }
  })
}

function createDB() {
  const store = {}
  let autoId = 0

  const command = {
    inc: (v) => ({ __op: 'inc', v }),
    gte: (v) => ({ __op: 'gte', v }),
    eq: (v) => ({ __op: 'eq', v }),
    in: (v) => ({ __op: 'in', v }),
    neq: (v) => ({ __op: 'neq', v }),
    lt: (v) => ({ __op: 'lt', v })
  }

  function table(name) {
    if (!store[name]) store[name] = new Map()
    return store[name]
  }

  function collection(name) {
    const col = table(name)
    const q = { cond: null, orderKey: null, dir: 'asc', skipN: 0, limitN: 0 }

    const api = {
      doc(id) {
        return {
          async get() {
            if (!col.has(id)) {
              const e = new Error('document.get:fail document with _id ' + id + ' does not exist')
              e.errCode = -502004
              throw e
            }
            return { data: clone(col.get(id)) }
          },
          async set({ data }) {
            col.set(id, Object.assign(clone(data), { _id: id }))
            return { stats: { updated: 1 } }
          },
          async update({ data }) {
            if (!col.has(id)) return { stats: { updated: 0 } }
            applyUpdate(col.get(id), data)
            return { stats: { updated: 1 } }
          }
        }
      },

      where(cond) {
        q.cond = cond
        return api
      },
      orderBy(key, dir) {
        q.orderKey = key
        q.dir = dir || 'asc'
        return api
      },
      skip(n) {
        q.skipN = n
        return api
      },
      limit(n) {
        q.limitN = n
        return api
      },

      async get() {
        let arr = Array.from(col.values()).filter((d) => matchDoc(d, q.cond))
        if (q.orderKey) {
          arr.sort((a, b) => {
            const x = a[q.orderKey]
            const y = b[q.orderKey]
            const r = x > y ? 1 : x < y ? -1 : 0
            return q.dir === 'desc' ? -r : r
          })
        }
        if (q.skipN) arr = arr.slice(q.skipN)
        if (q.limitN) arr = arr.slice(0, q.limitN)
        return { data: arr.map(clone) }
      },

      async count() {
        return { total: Array.from(col.values()).filter((d) => matchDoc(d, q.cond)).length }
      },

      async add({ data }) {
        autoId += 1
        const id = data._id || 'auto-' + autoId
        col.set(id, Object.assign(clone(data), { _id: id }))
        return { _id: id }
      },

      async update({ data }) {
        let n = 0
        col.forEach((d) => {
          if (matchDoc(d, q.cond)) {
            applyUpdate(d, data)
            n += 1
          }
        })
        return { stats: { updated: n } }
      },

      async remove() {
        let n = 0
        Array.from(col.keys()).forEach((id) => {
          if (matchDoc(col.get(id), q.cond)) {
            col.delete(id)
            n += 1
          }
        })
        return { stats: { removed: n } }
      }
    }

    return api
  }

  const db = {
    command,
    collection,
    serverDate: () => new Date(),
    Geo: { Point: (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] }) },

    // 每个用例开始前重置数据；对象本身不换，否则云函数里闭包持有的 db 会失效
    reset(seed) {
      Object.keys(store).forEach((k) => delete store[k])
      autoId = 0
      const s = seed || {}
      Object.keys(s).forEach((name) => {
        const m = table(name)
        s[name].forEach((d) => {
          m.set(d._id, clone(d))
        })
      })
      return db
    },

    // 给断言用：直接看某个集合的全部文档
    dump(name) {
      return Array.from(table(name).values()).map(clone)
    },

    find(name, id) {
      const m = table(name)
      return m.has(id) ? clone(m.get(id)) : null
    }
  }

  return db
}

module.exports = { createDB, clone }
