/**
 * client.js —— 观测台的浏览器半边（DSH「设置 → 鱼」里的一节）
 *
 * 为什么要有这一半（2026-10-22 定案）：
 *   宿主那半边 `observe.js` 注册的 `/dsh-fish/*` 路由是 JSON API，但**没有一个能点开的页面**——
 *   在浏览器里直接输 `/dsh-fish` 会被 connection 的信任栅栏挡成 401（它要的是 App 内的登录 cookie）。
 *   而 whale 的实证说明：**在 App 内部**（设置页里）同源 fetch 这些路由是通的，cookie 天然带着。
 *   所以观测台的正确形态是 settings.section，不是一个独立 HTML 页面。
 *
 * 数据流：section ⇄ 同源 fetch `/dsh-fish/*` ⇄ `~/.dsh-fish/`
 *   这里**只读 + 改环境**（时间窗、配额、日记可见性、冷落阈值），
 *   没有任何指向她本人的控件 —— 那是 B §8 的红线。
 */
window.__ModuleLoader__.load({
  // 这个 id 必须**等于 package.json 的包名**，不是短名：client-modules 用 loader
  // 条目名（完整包标识）去解析浏览器 bundle，注册时名字对不上，这一节就静默挂不上
  // ——宿主那半边照常跑，设置页却什么也不显示（2026-11-05 改名 @ssamurias/dsh-fish 后踩过）。
  id: '@ssamurias/dsh-fish',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    // BEGIN shared pressure formulas
    const pressureVersions = { capacity: 'capacity_v0.1', request: 'request_v0.1', structure: 'structure_v0.1', composite: 'composite_v0.1' }
    const compositeDefaults = { A: { wc: .5, wr: .3, wq: .2 }, B: { wc: .5, wr: .3, wq: .2 }, C: { wr: .6, wq: .4, mu: .35 } }

    function scoreCapacity(c, g, gamma, horizon, lambda) {
      const bounded = value => Math.min(1, Math.max(0, value))
      const capacity = Number.isFinite(c) ? bounded(c / 100) : null
      const cScore = capacity == null ? null : 100 * capacity ** gamma
      const remainingUse = capacity == null || capacity >= 1 || !Number.isFinite(g)
        ? null : bounded(horizon * Math.max(g, 0) / (100 * (1 - capacity)))
      const score = capacity === 1 ? 100 : remainingUse == null ? null
        : 100 * (1 - (1 - capacity ** gamma) * (1 - lambda * remainingUse))
      const forecast = capacity != null && Number.isFinite(g) ? bounded(capacity + horizon * g / 100) : null
      return { capacity, cScore, remainingUse, score, forecast }
    }

    function sessionCapacityAdvice(occupancy, growth) {
      if (!Number.isFinite(occupancy) || occupancy < 0) return { level: 'unknown', five: null, ten: null }
      const { gamma, lambda } = pressureDefaults.capacity
      const forecast = horizon => {
        const value = scoreCapacity(occupancy, growth, gamma, horizon, lambda).forecast
        return Number.isFinite(value) ? 100 * value : null
      }
      const five = forecast(5)
      const ten = forecast(10)
      const reaches = (value, threshold) => Number.isFinite(value) && value >= threshold - 1e-10
      const level = reaches(occupancy, 95) ? 'switch'
        : reaches(occupancy, 85) || reaches(five, 95) ? 'prepare'
          : reaches(occupancy, 70) || reaches(ten, 85) ? 'watch' : 'continue'
      return { level, five, ten }
    }

    function scoreRequestBurden(data, rho, beta, tau, recentWeight) {
      function bounds(sample) {
        if (!(sample?.rounds > 0) || ![sample.knownMiss, sample.cached, sample.unknownInput, sample.output].every(Number.isFinite)) return null
        const known = sample.knownMiss + rho * sample.cached + beta * sample.output
        return [(known + rho * sample.unknownInput) / sample.rounds, (known + sample.unknownInput) / sample.rounds]
      }
      const all = bounds(data?.all)
      const recent = bounds(data?.recent)
      const ratios = data?.window > 0 && all && recent
        ? all.map((value, i) => recentWeight === 0 ? value / data.window : recentWeight === 1 ? recent[i] / data.window
          : ((1 - recentWeight) * value + recentWeight * recent[i]) / data.window) : null
      return { all, recent, ratios, scores: ratios?.map(value => -100 * Math.expm1(-value / tau)) }
    }

    function scoreStructure(current, repeated, retry, toolWeight, epsilon, eta) {
      const valid = value => Number.isFinite(value) && value >= 0 && value <= 100
      const tool = valid(current) && valid(repeated) ? toolWeight * (current / 100) + (1 - toolWeight) * (repeated / 100) : null
      const failure = Number.isFinite(retry) ? -Math.expm1(-retry / (100 * epsilon)) : null
      const score = tool != null && (failure != null || eta === 0)
        ? 100 * (1 - (1 - tool) * (1 - eta * (failure ?? 0))) : null
      return { tool, failure, score }
    }

    function capacityInputs(dictionary) {
      const occupancy = dictionary.find(metric => metric.id === 'C')?.rows.find(row => row.label === '窗口占用率')?.value
      const growth = dictionary.find(metric => metric.id === 'G')?.rows ?? []
      const windows = [[5, .5], [10, .3], [20, .2]].map(([rounds, weight]) => {
        const row = growth.find(item => item.label === '平均净增长' && item.scope === '最近 ' + rounds + ' 轮')
        return { rounds, weight, value: row?.value, pairs: row?.raw_value?.comparablePairs ?? 0,
          requestPairs: row?.raw_value?.requestPairs ?? 0, compacted: row?.raw_value?.compacted }
      })
      const available = windows.filter(window => Number.isFinite(window.value) && window.pairs > 0)
      return { occupancy: Number.isFinite(occupancy) ? 100 * occupancy : null, windows,
        growth: available.length ? 100 * available.reduce((sum, window) => sum + window.value * window.weight, 0)
          / available.reduce((sum, window) => sum + window.weight, 0) : null }
    }

    function scoreComposite(scores, parameters, invalidStructure = false) {
      if (invalidStructure) return {
        A: { score: null, contributions: null }, B: { score: null, factors: [null, null, null], product: null, disabled: false },
        C: { score: null, base: null, mix: null, correction: null },
      }
      const normalized = scores.map(value => Number.isFinite(value) && value >= 0 && value <= 100 ? value / 100 : null)
      const [c, r, q] = normalized
      const { A, B, C } = parameters
      const weightsA = [A.wc, A.wr, A.wq]
      const weightsB = [B.wc, B.wr, B.wq]
      const sumA = A.wc + A.wr + A.wq
      const valid = weights => normalized.every((value, i) => weights[i] === 0 || value != null)
      const contributions = sumA > 0 && valid(weightsA)
        ? weightsA.map((weight, i) => weight === 0 ? 0 : weight / sumA * normalized[i]) : null
      const factors = weightsB.map((weight, i) => weight === 0 ? 1 : normalized[i] == null ? null : (1 - normalized[i]) ** weight)
      const product = factors.every(Number.isFinite) ? factors.reduce((a, b) => a * b, 1) : null
      const sumC = C.wr + C.wq
      const mix = sumC === 0 ? 0 : valid([0, C.wr, C.wq]) ? ((r ?? 0) * C.wr + (q ?? 0) * C.wq) / sumC : null
      const correction = c == null ? null : c === 1 || C.mu === 0 ? 0 : mix == null ? null : C.mu * (1 - c) * mix
      const points = value => Math.min(100, Math.max(0, 100 * value))
      return {
        A: { score: contributions ? points(contributions.reduce((a, b) => a + b, 0)) : null, contributions },
        B: { score: factors.includes(0) ? 100 : product == null ? null : points(1 - product), factors, product,
          disabled: weightsB.every(weight => weight === 0) },
        C: { score: correction == null ? null : points(c + correction), base: c, mix, correction },
      }
    }

    function pressureStatistics(current, values) {
      const scores = values.filter(Number.isFinite).sort((a, b) => a - b)
      const count = scores.length
      const middle = Math.floor(count / 2)
      const median = count === 0 ? null : count % 2 ? scores[middle] : (scores[middle - 1] + scores[middle]) / 2
      const comparable = median != null && Number.isFinite(current)
      const percentile = comparable ? 100 * scores.reduce((rank, score) => rank + (score < current ? 1 : score === current ? .5 : 0), 0) / count : null
      return { count, median, percentile, difference: comparable ? current - median : null }
    }

    function scoreDiagnostic(inputs, parameters) {
      const { capacity, request, structure } = parameters
      const [current, repeated, retry] = inputs.structure.map(value => Number.isFinite(value) ? 100 * value : null)
      return [
        scoreCapacity(inputs.capacity.occupancy, inputs.capacity.growth, capacity.gamma, capacity.horizon, capacity.lambda).score,
        scoreRequestBurden(inputs.request, request.rho, request.beta, request.tau, request.recentWeight).scores?.[1] ?? null,
        inputs.invalidStructure ? null : scoreStructure(current, repeated, retry, structure.toolWeight, structure.epsilon, structure.eta).score,
      ]
    }

    const pressureDefaults = {
      capacity: { gamma: 2, horizon: 10, lambda: .35 },
      request: { rho: 1, beta: 1, tau: 1, recentWeight: .6 },
      structure: { toolWeight: .7, epsilon: .05, eta: .3 },
      composite: compositeDefaults,
    }

    function sameRoundDiagnostic(current, historical, strict = false) {
      return current?.rounds > 0 && current.id !== historical.id && current.rounds === historical.rounds
        && (!strict || (current.route != null && current.route === historical.route))
        && current.diagnosticsVersion === historical.diagnosticsVersion
        && JSON.stringify(current.versions) === JSON.stringify(historical.versions)
    }

    function trendSegments(points) {
      const segments = []
      let previous = null
      for (const point of points) {
        if (!Number.isFinite(point.score)) {
          previous = null
          continue
        }
        if (previous !== point.round - 1) segments.push([])
        segments.at(-1).push(point)
        previous = point.round
      }
      return segments
    }

    const backtestMethods = ['linear5', 'linear10', 'weighted']
    const backtestHorizons = [5, 10, 20]

    function forecastChildren(prefix, origin, horizon, method) {
      const windows = method === 'linear5' ? [[5, 1]] : method === 'linear10' ? [[10, 1]]
        : [[5, .5], [10, .3], [20, .2]]
      const last = prefix.get(origin)
      if (!last?.children?.every(Number.isFinite)) return null
      const slopes = [0, 0, 0]
      for (const [width, weight] of windows) {
        const middle = (width - 1) / 2
        const denominator = width * (width ** 2 - 1) / 12
        for (let i = 0; i < width; i++) {
          const point = prefix.get(origin - width + 1 + i)
          if (!point?.children?.every(Number.isFinite)) return null
          for (let dimension = 0; dimension < 3; dimension++) {
            slopes[dimension] += weight * (i - middle) * point.children[dimension] / denominator
          }
        }
      }
      return last.children.map((score, dimension) => Math.max(0, Math.min(100, score + horizon * slopes[dimension])))
    }

    function forecastPressure(prefix, origin, horizon, method, parameters) {
      const children = forecastChildren(prefix, origin, horizon, method)
      return children ? scoreComposite(children, parameters) : null
    }

    function pressureContributions(start, end, plan, parameters) {
      if (!start?.every(Number.isFinite) || !end?.every(Number.isFinite)) return null
      const score = values => scoreComposite(values, parameters)[plan]?.score
      if (!Number.isFinite(score(start)) || !Number.isFinite(score(end))) return null
      if (plan === 'A') {
        const { wc, wr, wq } = parameters.A
        const weights = [wc, wr, wq]
        const total = wc + wr + wq
        return weights.map((weight, i) => (end[i] - start[i]) * weight / total)
      }
      const contributions = [0, 0, 0]
      for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
        const values = [...start]
        let before = score(values)
        for (const index of order) {
          values[index] = end[index]
          const after = score(values)
          contributions[index] += (after - before) / 6
          before = after
        }
      }
      return contributions
    }

    function pressureBacktestRecords(sessions, parameters) {
      const records = []
      for (const [sessionId, points] of sessions) {
        const observed = new Map(points.map(point => [point.round, point]))
        const prefix = new Map()
        const lastRound = points.at(-1)?.round ?? 0
        const compactions = points.filter(point => point.markers?.some(marker =>
          ['压缩成功', '裁剪'].includes(marker.type))).map(point => point.round)
        let index = 0
        for (let origin = 20; origin + 5 <= lastRound; origin += 5) {
          while (index < points.length && points[index].round <= origin) {
            prefix.set(points[index].round, points[index])
            index++
          }
          for (const horizon of backtestHorizons) {
            const target = origin + horizon
            const actual = observed.get(target)?.scores
            if (!actual) continue
            const before = compactions.some(round => round > origin && round <= target)
            const after = compactions.some(round => round > origin - 5 && round <= origin)
            const groups = ['overall', ...(before ? ['before'] : []), ...(after ? ['after'] : []),
              ...(!before && !after ? ['neither'] : [])]
            for (const method of backtestMethods) {
              const predictedChildren = forecastChildren(prefix, origin, horizon, method)
              if (!predictedChildren) continue
              const predicted = scoreComposite(predictedChildren, parameters)
              for (const plan of ['A', 'B', 'C']) {
                const estimate = predicted[plan]?.score
                const observedScore = actual[plan]?.score
                if (Number.isFinite(estimate) && Number.isFinite(observedScore)) {
                  records.push({ sessionId, origin, target, horizon, method, plan, estimate, actual: observedScore, predictedChildren, groups })
                }
              }
            }
          }
        }
      }
      return records
    }

    function commonPressureBacktestRecords(records, methods) {
      const key = row => JSON.stringify([row.sessionId, row.origin, row.horizon, row.plan])
      const availability = new Map()
      for (const row of records) {
        if (!methods.includes(row.method)) continue
        const id = key(row)
        if (!availability.has(id)) availability.set(id, new Set())
        availability.get(id).add(row.method)
      }
      return records.filter(row => methods.includes(row.method) && availability.get(key(row))?.size === methods.length)
    }

    function summarizePressureBacktest(records) {
      const groups = ['overall', 'before', 'after', 'neither']
      const rows = backtestMethods.flatMap(method => backtestHorizons.flatMap(horizon => ['A', 'B', 'C'].map(plan => ({
        method, horizon, plan, groups: Object.fromEntries(groups.map(group => [group,
          { count: 0, absolute: 0, signed: 0, sessions: new Set() }])),
      }))))
      const byKey = new Map(rows.map(row => [[row.method, row.horizon, row.plan].join(':'), row]))
      for (const record of records) {
        const row = byKey.get([record.method, record.horizon, record.plan].join(':'))
        const error = record.estimate - record.actual
        for (const stratum of record.groups) {
          const group = row.groups[stratum]
          group.count++
          group.absolute += Math.abs(error)
          group.signed += error
          group.sessions.add(record.sessionId)
        }
      }
      return rows.map(row => ({ ...row, groups: Object.fromEntries(Object.entries(row.groups).map(([key, group]) => [
        key, { count: group.count, sessions: group.sessions.size, mae: group.count ? group.absolute / group.count : null,
          bias: group.count ? group.signed / group.count : null },
      ])) }))
    }

    function runPressureBacktest(sessions, parameters) {
      return summarizePressureBacktest(pressureBacktestRecords(sessions, parameters))
    }
    // END shared pressure formulas

    const React = require('react')
    const { createElement: h, useCallback, useEffect, useRef, useState } = React

    // 旁观者视角的第三人称（issue #139）。只用于**固定文案**：设置页说明、状态卡、
    // 提示语。她说过的话、日记、事件原文一律不经过这里——那些是她的原话，不替她改字。
    // 默认「她」；config.self.pronoun 可选「他」/「祂」（只经 /config API 改，设置页没有控件）。
    let SELF_SHE = '她'
    function S(text) {
      return String(text ?? '').split('她').join(SELF_SHE)
    }

    // 说明页那批文案（lib/wiki.js）用的是 `{S}` 占位而不是「她」：
    // 那边同时被服务端整页渲染（另一个进程，读不到这里这个变量），
    // 所以两边约定同一个占位符，各自替换。理由和 S() 一样——改称呼不该让说明书跟不上。
    function W(text) {
      return String(text ?? '').split('{S}').join(SELF_SHE)
    }

    // 插件 API 前缀不能写死 '/dsh-fish'：DSH 被反向代理挂在子路径下时
    // （如 /app/deepseek-harness/fngateway/），站点绝对路径会绕过前缀打 404（issue #132）。
    // 页面带 <base href="./"> 时 baseURI 就是子路径目录；根路径部署下仍是 '/dsh-fish'。
    // 宿主若注入 __DSH_BASE_PATH__，优先用它。
    const API = (() => {
      try {
        const injected = typeof window !== 'undefined' ? window.__DSH_BASE_PATH__ : undefined
        if (typeof injected === 'string' && injected.startsWith('/')) {
          const base = injected.replace(/\/+$/, '')
          return base ? `${base}/dsh-fish` : '/dsh-fish'
        }
        const base = typeof document !== 'undefined' ? document.baseURI : undefined
        if (!base) return '/dsh-fish'
        const dir = /\/$/.test(base) ? base : base.slice(0, base.lastIndexOf('/') + 1)
        return new URL('dsh-fish', dir).pathname.replace(/\/$/, '') || '/dsh-fish'
      } catch {
        return '/dsh-fish'
      }
    })()
    const NS = 'fish'
    // 2026-12-18（审计 3F G24-08/G24-11）：跨渲染的小状态放组件外，不新增 hook 下标
    // （client.test 按固定下标取组件的 state）。fieldTimers 存数字输入防抖定时器。
    const uiRuntime = { fieldTimers: Object.create(null), workSeq: 0 }

    // 「查多久的记录」的选项与本地存键（2026-11-07，用户反馈）。
    // 选项必须与服务端 /history 的夹值一致：以前这里给到 365，而 observe.js 与
    // history.js 都 `Math.min(180, …)`——选「一年」实际只拿到半年。现在两边都到 366。
    const HIST_DAYS_OPTIONS = [1, 7, 14, 30, 90, 180, 365]
    const HIST_DAYS_KEY = `${NS}.histDays`
    // 存/取「查多久的记录」（2026-11-07，用户反馈）：以前它只是组件里的 useState(14)，
    // 关掉设置页再打开就回到 14，看起来像配置丢了。浏览器里存 localStorage；
    // 宿主测试环境没有它（或隐私模式不让写），退回去也不影响别处。
    const readHistDays = () => {
      try {
        const n = Number(globalThis.localStorage?.getItem?.(HIST_DAYS_KEY))
        return HIST_DAYS_OPTIONS.includes(n) ? n : 14
      } catch { return 14 }
    }
    const storeHistDays = (n) => {
      try { globalThis.localStorage?.setItem?.(HIST_DAYS_KEY, String(n)) } catch { /* 存不下就算了 */ }
    }

    // ------------------------------------------------- 工具名白名单（2026-10-24）
    // 客户端就地实现一份，规则与 lib/settings.js 的 validateToolNames 一致
    // （那份是 node 模块，这边只能 require('react')，拿不到）。
    // 真正的拦截在服务端 /config：拼错的名字连盘都写不进去。
    const TOOL_NAME_RE = /^[a-z][a-z0-9_-]*$/
    function parseToolNames(input) {
      // 与 lib/settings.js 同一份规则：数组里夹带逗号也要再拆一次
      const raw = (Array.isArray(input) ? input : [input]).flatMap((x) => String(x ?? '').split(/[,，\s]+/))
      const seen = new Set()
      const out = []
      for (const x of raw) {
        const s = x.trim()
        if (!s || seen.has(s)) continue
        seen.add(s)
        out.push(s)
      }
      return out
    }
    function checkToolNames(input, known) {
      const names = parseToolNames(input)
      const set = Array.isArray(known) && known.length ? new Set(known.map(String)) : null
      const unknown = names.filter((n) => !TOOL_NAME_RE.test(n) || (set && !set.has(n)))
      return { ok: unknown.length === 0, names, unknown, checked: Boolean(set) }
    }

    // ------------------------------------------------- 本地时间（2026-11-03）
    // 事件里的 ts 是 UTC（toISOString() 带 Z）。以前界面直接 `String(ts).slice(0,16)`，
    // 切出来的是 UTC 那一刻，东八区看小纸条永远早 8 小时——而正文里她自己写的
    // 「现在十点多」又是对的，两边对不上（github:ssamurias/dsh-fish#19）。
    //
    // 客户端只能 require('react')，拿不到 lib/settings.js 的 dateKey，所以就地实现一份
    // （同上面 parseToolNames 的做法）。服务端那份在 lib/inbox.js 里，改规则时两边一起改。
    const pad2 = (n) => String(n).padStart(2, '0')
    /** @returns {'YYYY-MM-DD HH:MM'} 解析不出来时返回空串（宁可不印，也不印错） */
    function localStamp(ts) {
      const ms = Date.parse(String(ts ?? ''))
      if (!Number.isFinite(ms)) return ''
      const d = new Date(ms)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    }

    // ---------------------------------------------------------------- 样式
    const CSS_TAG = 'dsh-fish/section.css'
    const CSS = [
      '.dfish{color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:14px}',
      '.dfish h2{margin:0;font-size:16px;font-weight:500;line-height:24px}',
      '.dfish .sub{color:var(--dsw-alias-label-tertiary);font-size:12.5px;line-height:19px;margin:0}',
      '.dfish .card{border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;padding:12px 14px}',
      '.dfish .webui-entry{display:flex;align-items:center;gap:12px;min-height:78px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l2,#d9dee5);border-radius:8px;color:var(--dsw-alias-label-primary,#222);text-decoration:none;background:var(--dsw-alias-background-primary,transparent);transition:border-color .15s,background .15s}',
      '.dfish .webui-entry:hover{border-color:#6b9997;background:rgba(15,143,142,.045);text-decoration:none}',
      '.dfish .webui-entry:focus-visible{outline:2px solid #0f8f8e;outline-offset:3px}',
      '.dfish .webui-entry-icon{display:grid;place-items:center;flex:0 0 42px;width:42px;height:42px;border-radius:8px;background:rgba(15,143,142,.09);color:#188583}',
      '.dfish .webui-entry-icon svg{width:24px;height:24px}',
      '.dfish .webui-entry-copy{display:flex;flex:1;min-width:0;flex-direction:column;gap:4px}',
      '.dfish .webui-entry-title{font-size:14px;font-weight:600;line-height:20px}',
      '.dfish .webui-entry-detail{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#777);overflow-wrap:anywhere}',
      '.dfish .webui-entry-arrow{flex:none;font-size:21px;line-height:24px;color:var(--dsw-alias-label-tertiary,#777)}',
      '.dfish details.adv{grid-column:1/-1;margin-top:6px}',
      '.dfish details.adv>summary{cursor:pointer;font-size:12.5px;color:var(--dsw-alias-label-tertiary);list-style:none}',
      '.dfish details.adv>summary::-webkit-details-marker{display:none}',
      '.dfish details.adv>summary::before{content:"▸ ";}',
      '.dfish details.adv[open]>summary::before{content:"▾ ";}',
      '.dfish details.adv>summary:hover{color:var(--dsw-alias-label-primary)}',
      '.dfish details.adv .advbody{margin-top:8px;display:flex;flex-direction:column;gap:8px}',
      '.dfish .card>h3{margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:.06em;color:var(--dsw-alias-label-tertiary);text-transform:uppercase}',
      // 记忆后端（2026-12-12，用户 m11739）：原来是一串裸标签和一行「未检测到…」，
      // 放在页签最上方像没写完的表单。收成一张卡：状态点 + 名称 + 当前后端徽标，
      // 右侧一颗刷新；说明压到一行，迁移/授权等次要动作放到底部。
      '.dfish .mem-backend{grid-column:1/-1;display:flex;flex-direction:column;gap:9px;padding:13px 16px}',
      '.dfish .mem-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}',
      '.dfish .mem-title{display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden}',
      '.dfish .mem-title .mem-name{margin:0;font-size:14px;font-weight:600;letter-spacing:0;text-transform:none;color:var(--dsw-alias-label-primary);white-space:nowrap}',
      '.dfish .mem-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary);box-shadow:0 0 0 3px rgba(128,128,128,.12)}',
      '.dfish .mem-dot.on{background:#30a46c;box-shadow:0 0 0 3px rgba(48,164,108,.14)}',
      '.dfish .mem-dot.warn{background:#e5a50a;box-shadow:0 0 0 3px rgba(229,165,10,.14)}',
      '.dfish .mem-dot.off{background:#e5484d;box-shadow:0 0 0 3px rgba(229,72,77,.14)}',
      '.dfish .mem-badge{min-width:0;max-width:min(190px,46vw);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;line-height:18px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;color:var(--dsw-alias-label-tertiary)}',
      '.dfish .mem-badge.on{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-border-l3)}',
      '.dfish .mem-refresh{flex:none;width:28px;height:28px;padding:0;font-size:15px;line-height:1;color:var(--dsw-alias-label-tertiary)}',
      '.dfish .mem-refresh:hover:not(:disabled){color:var(--dsw-alias-state-business-primary)}',
      '.dfish .mem-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px}',
      '.dfish .mem-pick{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-tertiary))}',
      '.dfish .mem-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.dfish .mem-req{border-top:1px solid var(--dsw-alias-border-l2);padding-top:9px;display:flex;flex-direction:column;gap:4px}',
      '.dfish .mem-req>h4{margin:0;font-size:12.5px;font-weight:600}',
      '.dfish .kv{display:grid;grid-template-columns:auto 1fr;gap:5px 14px;font-size:13px;line-height:19px}',
      '.dfish .kv b{color:var(--dsw-alias-label-tertiary);font-weight:400}',
      '.dfish ul{margin:0;padding-left:17px;font-size:13px;line-height:20px}',
      '.dfish li{margin:3px 0}',
      '.dfish .tag{display:inline-block;padding:0 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);font-size:11px;color:var(--dsw-alias-label-tertiary);margin-left:6px}',
      // 工具分组胶囊（2026-11-04，issue #20）。以前只有一个逗号分隔的输入框，
      // 用户既不知道这台机器上到底有哪些工具，也不知道该填哪个——只能去翻日志。
      // 现在按来源分组摆出来，点一下就是加/减白名单，输入框退成手工兜底。
      '.dfish .chips{display:flex;flex-wrap:wrap;gap:6px;margin:5px 0 0}',
      '.dfish .chip{background:transparent;border:.5px solid var(--dsw-alias-border-l2);border-radius:999px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-tertiary));font-size:11.5px;height:22px;padding:0 9px;cursor:pointer;white-space:nowrap}',
      '.dfish .chip:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
      '.dfish .chip.on{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);background:rgba(128,128,128,.10)}',
      '.dfish .chip.her{cursor:default;opacity:.8}',
      '.dfish .chip.blk{border-style:dashed}',
      '.dfish .grouphd{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary);margin:11px 0 0}',
      // 折叠条（2026-11-04，用户反馈）：一百多个胶囊全摊开等于没有界面。
      // 按名字前缀分族、默认全收着，点哪族开哪族。
      '.dfish .famhd{display:flex;align-items:center;gap:6px;width:100%;height:24px;text-align:left;background:transparent;border:0;border-radius:6px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-tertiary));font-size:12px;line-height:18px;padding:0 4px;margin:3px 0 0;cursor:pointer}',
      '.dfish .famhd:hover:not(:disabled){background:rgba(128,128,128,.10);color:var(--dsw-alias-label-primary)}',
      '.dfish .famhd .famcaret{flex:none;width:9px;font-size:10px;opacity:.7}',
      '.dfish .famhd .famname{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Consolas,monospace}',
      '.dfish .famhd .famcnt{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.dfish .famhd.open .famname{color:var(--dsw-alias-label-primary)}',
      // 族标题右边那颗「补齐」（issue #191 方案 C）：小、克制，跟族标题同一行。
      '.dfish .famfill{flex:none;height:22px;padding:0 7px;font-size:11px;line-height:20px;border-radius:6px;border:1px solid rgba(128,128,128,.35);background:transparent;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-tertiary));cursor:pointer;white-space:nowrap}',
      '.dfish .famfill:hover{background:rgba(128,128,128,.12);color:var(--dsw-alias-label-primary)}',
      '.dfish .chipsnote{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary);background:rgba(128,128,128,.07);border-radius:6px;padding:6px 8px;margin:0 0 4px}',
      '.dfish pre{margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit);font-family:ui-monospace,Consolas,monospace}',
      '.dfish .empty{color:var(--dsw-alias-label-tertiary);font-size:13px;margin:0}',
      '.dfish .dim{color:var(--dsw-alias-label-tertiary);font-size:12px}',
      '.dfish .err{color:#e5484d;font-size:12.5px;white-space:pre-wrap}',
      '.dfish .ok{color:#30a46c;font-size:12.5px;white-space:pre-wrap}',
      '.dfish .row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}',
      '.dfish .form{display:flex;flex-direction:column;gap:9px;font-size:13px}',
      '.dfish .form label{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.dfish input[type=number]{width:62px;background:transparent;border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;color:var(--dsw-alias-label-primary);font-size:12.5px;height:26px;padding:0 7px;outline:none}',
      '.dfish input[type=text]{flex:1;min-width:200px;background:transparent;border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;color:var(--dsw-alias-label-primary);font-size:12.5px;height:26px;padding:0 7px;outline:none}',
      '.dfish button{background:transparent;border:.5px solid var(--dsw-alias-border-l2);border-radius:7px;color:var(--dsw-alias-label-primary);font-size:12.5px;height:28px;padding:0 12px;cursor:pointer}',
      '.dfish button:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
      '.dfish button:disabled{opacity:.5;cursor:default}',
      // 说明入口（2026-11-16，用户 m04417）：默认的蓝链跟这一页的按钮、胶囊完全不是一个语言——
      // 一串带下划线的蓝字插在卡片里，像从别处粘过来的。改成和按钮同高同圆角的「引导钮」：
      // 描边用 border-l3（比普通按钮的 l2 略重一点，认出它是主操作），字色跟正文一样，
      // 只有悬停时才泛出 business-primary —— 读起来是按钮，不是链接。
      '.dfish .go{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l3);border-radius:7px;color:var(--dsw-alias-label-primary);background:rgba(128,128,128,.06);font-size:12.5px;text-decoration:none;white-space:nowrap}',
      '.dfish .go:hover{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);text-decoration:none}',
      '.dfish .go .arrow{font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:1}',
      '.dfish .go:hover .arrow{color:var(--dsw-alias-state-business-primary)}',
      '.dfish textarea{width:100%;box-sizing:border-box;min-height:66px;resize:vertical;background:transparent;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;padding:8px 10px;outline:none}',
      // 卡片内的两格切换（扫码 / 粘贴 cookie，2026-11-02）。
      // 刻意不复用页面顶部那套 .tabs/.tab：那是导航栏的类名，卡片里再套一层
      // 会渲染成「多了一行页面页签」，而且下面 85~96 行同名定义会把它逐条覆盖掉。
      '.dfish .seg{display:inline-flex;gap:2px;padding:2px;margin:0 0 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:rgba(128,128,128,.06)}',
      '.dfish .seg>button{height:24px;padding:0 11px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-tertiary));font-size:12px}',
      '.dfish .seg>button:hover:not(:disabled):not(.on){background:rgba(128,128,128,.12);color:var(--dsw-alias-label-primary);border:0}',
      '.dfish .seg>button.on{background:rgba(128,128,128,.18);color:var(--dsw-alias-state-business-primary);font-weight:500}',
      '.dfish .seg>button.on:hover{color:var(--dsw-alias-state-business-primary);background:rgba(128,128,128,.24)}',
      '.dfish .said{white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:21px;border-left:2px solid var(--dsw-alias-border-l2);padding-left:10px;margin:6px 0}',
      '.dfish .badge{display:inline-block;min-width:16px;text-align:center;padding:0 5px;border-radius:999px;background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-inverted,#fff);font-size:10.5px;line-height:16px;margin-left:6px}',
      '.dfish .tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;padding:5px;background:rgba(128,128,128,.06)}',
      '.dfish .tab{background:transparent;border:.5px solid transparent;border-radius:7px;height:28px;padding:0 11px;font-size:12.5px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-tertiary));cursor:pointer}',
      '.dfish .tab:hover{color:var(--dsw-alias-label-primary);background:rgba(128,128,128,.12)}',
      // 选中态踩过两次坑（2026-10-25 用户真机截图暴露）：
      // ① 最初写死 color:#fff —— 深色主题下白字压白底，整片看不见；
      // ② 改成 brand-primary 当底色 —— 那其实是「正文墨色」（浅色 #0f1115 近黑 / 深色 #f9fafb 近白），
      //    于是浅色主题出现黑块、深色主题出现白块，仍然难看。
      // 正确做法：底色只用中性的浅罩层，强调靠 state-business-primary 的字色和描边。
      '.dfish .tab.on{background:rgba(128,128,128,.18);border-color:var(--dsw-alias-border-l3);color:var(--dsw-alias-state-business-primary);font-weight:500}',
      '.dfish .tab.on:hover{color:var(--dsw-alias-state-business-primary);background:rgba(128,128,128,.24)}',
      '.dfish .tabs .grow{flex:1}',
      '.dfish .tabhint{font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);margin:-6px 0 0}',
      '.dfish .page{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:14px;align-items:start}',
      '.dfish .page>.card{min-width:0}',
      '.dfish .card.full{grid-column:1 / -1}',
      '.dfish .pressure-summary{display:grid;gap:9px;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr))}',
      '.dfish .pressure-metric{min-width:0;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:8px 10px}',
      '.dfish .pressure-value{font-variant-numeric:tabular-nums;font-size:15px;font-weight:600}',
      '.dfish .load-tabs{margin:8px 0 12px}',
      '.dfish .load-panel{display:grid;gap:8px;min-width:0}',
      '.dfish .load-heading{display:flex;align-items:baseline;justify-content:space-between;gap:6px;flex-wrap:wrap}',

      '.dfish .load-median-line{stroke:var(--dsw-alias-label-secondary);stroke-dasharray:4 3}',
      '.dfish .load-band{fill:currentColor;opacity:.16}',
      '.dfish .load-legend{display:flex;flex-wrap:wrap;gap:4px 12px}',
      '.dfish .load-reference{text-align:right}',
      '.dfish .load-delta{font-variant-numeric:tabular-nums}',
      '.dfish .load-factor{display:flex;align-items:baseline;gap:6px 10px;flex-wrap:wrap;padding:6px 0;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:12px}',
      '.dfish .load-factor label{display:flex;align-items:center;gap:5px;min-width:125px}',

      '.dfish .pressure-section{border-top:1px solid var(--dsw-alias-border-l2);margin-top:9px;padding-top:7px;min-width:0;font-size:12px}',
      '.dfish .pressure-section summary{cursor:pointer;font-size:12px;font-weight:500}',
      '.dfish .pressure-table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:12px;font-variant-numeric:tabular-nums}',
      '.dfish .pressure-table th,.dfish .pressure-table td{padding:6px 4px;text-align:left;overflow-wrap:anywhere;border-bottom:1px solid var(--dsw-alias-border-l2)}',
      '.dfish .pressure-table th{color:var(--dsw-alias-label-secondary);font-weight:500}',
      '.dfish .pressure-table :is(th,td):last-child{text-align:right}',
      '.dfish .grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px 18px}',
      // 2026-12-06（用户 m04472）：记忆页签的三组开关要固定一行两个；auto-fit 在窄卡里会掉成一列。
      '.dfish .grid2.two{grid-template-columns:repeat(2,minmax(0,1fr))}',
      '.dfish .fld{display:flex;flex-direction:column;gap:5px;min-width:0}',
      '.dfish .fl{display:flex;flex-direction:column;gap:2px}',
      '.dfish .flabel{font-size:13px;line-height:19px}',
      // 2026-11-08：hint 里可以用换行分段（E9 那行挑评论的规则要单独一行）。
      '.dfish .fhint{font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:pre-line}',
      '.dfish .hint{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary);margin:0}',
      '.dfish .warn{font-size:12px;line-height:18px;color:#b8860b;margin:6px 0}',
      // 下拉框（2026-10-25 用户真机反馈：暗色下「只有一个白条」，字全看不见）。
      // 根因：select 背景写的是 transparent，原生控件在深色主题里会用 UA 白底绘制，
      // 而字色是 label-primary（深色主题下接近白）——白底白字。option 弹层同理。
      // 修法：底色改成主题的不透明层色，option 显式给同一组底色/字色，
      // color-scheme 继承 <html> 上宿主设的 dark/light（原生弹层跟着切换）。
      '.dfish select{height:28px;border:.5px solid var(--dsw-alias-border-l2);border-radius:7px;background-color:var(--dsw-alias-bg-layer-1,Field);color:var(--dsw-alias-label-primary,CanvasText);color-scheme:inherit;font-size:12.5px;padding:0 8px;outline:none;cursor:pointer;max-width:240px}',
      '.dfish select option{background-color:var(--dsw-alias-bg-layer-1,Field);color:var(--dsw-alias-label-primary,CanvasText)}',
      '.dfish input[type=time]{height:28px;border:.5px solid var(--dsw-alias-border-l2);border-radius:7px;background-color:var(--dsw-alias-bg-layer-1,Field);color:var(--dsw-alias-label-primary,CanvasText);color-scheme:inherit;font-size:12.5px;padding:0 6px;outline:none}',
      '.dfish .step{width:26px;height:26px;padding:0;border-radius:6px;font-size:14px;line-height:1}',
      // 日记翻页条（2026-10-26）：日期多于一天才出现，一行放得下三个元素就够。
      '.dfish .pager{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:2px 0 8px}',
      '.dfish .pager button{height:24px;padding:0 10px;font-size:12px;border-radius:6px}',
      '.dfish .pager .dim{font-size:12px;font-variant-numeric:tabular-nums}',
      '.dfish .sw{position:relative;width:40px;height:22px;padding:0;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);background:rgba(128,128,128,.18);cursor:pointer;transition:background .15s}',
      '.dfish .sw .knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:left .15s}',
      '.dfish .sw.on{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}',
      '.dfish .sw.on .knob{left:20px}',
      '.dfish .savebar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:4px}',
      '.dfish button.primary{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-inverted,#fff)}',
      '.dfish button.primary:hover:not(:disabled){opacity:.9;color:var(--dsw-alias-label-primary-inverted,#fff)}',
      // GitHub 链接（2026-10-25 用户要求）：商标小图 + 文字，点开新窗口。
      // 用 inline-flex 让 icon 和文字基线对齐；hover 只换颜色不动位置。
      '.dfish .ghlink{display:inline-flex;align-items:center;gap:6px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);text-decoration:none;border-radius:6px;padding:2px 4px;margin-left:-4px}',
      '.dfish .ghlink:hover{color:var(--dsw-alias-state-business-primary);background:rgba(128,128,128,.1)}',
      '.dfish .ghlink svg{flex:0 0 auto}',
      // 常见问题解答按钮（2026-10-28 用户要求）：点开就地展开，不在设置页里铺满。
      // 2026-10-28 晚（用户 m00416「点了没有反应」）：原本是 `<a target="_blank">` 开新窗口，
      // 但宿主的信任栅栏只认 App 登录 cookie，新标签页一律 403 —— 换成 button + 面板。
      '.dfish .faq-btn{display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 16px;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);font-size:13.5px;text-decoration:none;background:transparent;cursor:pointer}',
      '.dfish .faq-btn:hover{background:rgba(128,128,128,.12);color:var(--dsw-alias-label-primary)}',
      '.dfish .faq-btn .arrow{opacity:.6;font-size:12px}',
      '.dfish .faq-panel{margin-top:10px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:rgba(128,128,128,.04);overflow:hidden}',
      '.dfish .faq-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-bottom:0.5px solid var(--dsw-alias-border-l2)}',
      '.dfish .faq-head button{height:24px;padding:0 10px;font-size:12px;border-radius:6px}',
      '.dfish .faq-body{max-height:52vh;overflow:auto;padding:4px 12px 12px}',
      '.dfish .faq-qa{padding:10px 0;border-bottom:0.5px solid var(--dsw-alias-border-l2)}',
      '.dfish .faq-qa:last-child{border-bottom:0}',
      '.dfish .faq-q{font-size:13.5px;font-weight:600;line-height:1.7}',
      '.dfish .faq-a{margin:6px 0 0;font-size:13px;line-height:1.75;color:var(--dsw-alias-label-secondary)}',
      // 扫码登录浮层（2026-11-02 按仓库配色重做）。
      // 原版把卡片写成 #fff 底 + #111 字，深色主题下是一块刺眼白板；
      // 强调色也用了 B 站蓝 #00aeec，和插件自己的强调色（state-business-primary）不同源。
      // 现在卡片走主题层色、按钮走通用 button 样式 + .go 强调类。
      // 唯一保留写死的白底是二维码本身：扫码要的是黑白高对比，跟着主题变成暗底反而扫不出来。
      '.dfish .qrovl{position:fixed;inset:0;z-index:91;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(0,0,0,.62)}',
      '.dfish .qrcard{width:min(340px,92vw);box-sizing:border-box;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary,CanvasText);border:.5px solid var(--dsw-alias-border-l3);border-radius:14px;padding:18px 18px 14px;text-align:center;box-shadow:0 12px 40px rgba(0,0,0,.45)}',
      '.dfish .qrcard h4{margin:0 0 12px;font-size:13.5px;font-weight:600;line-height:20px}',
      '.dfish .qrpic{display:block;width:100%;max-width:252px;margin:0 auto;border-radius:8px;background:#fff}',
      '.dfish .qrph{display:flex;align-items:center;justify-content:center;width:100%;max-width:252px;height:252px;margin:0 auto;box-sizing:border-box;border:.5px dashed var(--dsw-alias-border-l2);border-radius:8px;background:rgba(128,128,128,.06);color:var(--dsw-alias-label-tertiary);font-size:12.5px}',
      '.dfish .qrwho{margin:4px 0 6px;font-size:14px;line-height:20px}',
      '.dfish .qrstat{margin:10px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-tertiary))}',
      '.dfish .qrerr{margin:6px 0 0;font-size:12px;line-height:18px;color:#e5484d}',
      '.dfish .biliwarn{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:6px 0 10px;padding:10px 12px;border-radius:8px;background:rgba(229,72,77,.10);border:1px solid rgba(229,72,77,.35);font-size:12.5px;line-height:19px;color:#e5484d}',
      '.dfish .qrbtns{display:flex;gap:8px;justify-content:center;margin-top:14px}',
      '.dfish .qrbtns button{height:30px;padding:0 14px;font-size:13px;border-radius:8px}',
      '.dfish .qrbtns button.go{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary-inverted,#fff)}',
      '.dfish .qrbtns button.go:hover:not(:disabled){opacity:.9;color:var(--dsw-alias-label-primary-inverted,#fff);border-color:var(--dsw-alias-state-business-primary)}',
      // 看过的视频：两列大图卡片（2026-12-01，用户要求参考 dsh-bili-scroll）。
      // 按天分块，每块内部是 16:9 封面 + 两行标题 + 来路/UP 的网格。
      // 封面用 aspect-ratio 撑住高度，取不到图时那一格留灰底——不会把整行拽塌。
      '.dfish .histdays{display:flex;flex-direction:column;gap:16px;margin:2px 0}',
      '.dfish .histday{min-width:0}',
      '.dfish .histdayhd{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 7px;padding:0 0 5px;border-bottom:.5px solid var(--dsw-alias-border-l2);font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary)}',
      '.dfish .histdayhd b{font-weight:600;font-size:12.5px;letter-spacing:.02em;font-variant-numeric:tabular-nums}',
      '.dfish .histgrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}',
      '.dfish .histcard{display:flex;flex-direction:column;min-width:0;overflow:hidden;border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:rgba(128,128,128,.04);color:inherit;text-decoration:none;transition:border-color .15s,background .15s}',
      '.dfish .histcard:hover{border-color:var(--dsw-alias-state-business-primary);background:rgba(128,128,128,.08);color:inherit;text-decoration:none}',
      '.dfish .histcard:hover .histtitle{text-decoration:underline}',
      '.dfish .histcoverwrap{display:block;position:relative;aspect-ratio:16/9;background:rgba(128,128,128,.14);overflow:hidden}',
      '.dfish .histcover{display:block;width:100%;height:100%;object-fit:cover}',
      '.dfish .histbody{display:flex;flex-direction:column;gap:6px;padding:8px 10px 10px;min-width:0}',
      '.dfish .histtitle{font-size:13px;line-height:19px;font-weight:500;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}',
      '.dfish .histsub{display:flex;align-items:center;gap:6px;min-width:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.dfish .histsub .tag{margin-left:0;flex:0 0 auto}',
      '.dfish .histup{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // 「看过画面」是三种来路里最实的一种，卡片上给它一点颜色；另两种保持灰。
      '.dfish .histhow.watch{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}',
      // 手机窄屏（2026-12-01，用户要求：只在手机尺寸下变，电脑端一模一样）。
      // 走 @media 而不是 container：dsh-Go 的网页版就是把官方 UI 铺在整个 WebView 里，
      // 视口宽就是内容宽；桌面端超过 600 一行都不命中，样式与原来逐字相同。
      // 触控尺寸：宿主在「手机布局 + 粗指针」下会给 button/select/input 兜 44×44，
      // 这里自己先抬到 38–40，普通手机浏览器里也不至于太小；开关单独退出那条规则
      // （data-dsh-adapt="off"，见 03-widgets-header.js），否则 40×22 的胶囊会被撑成方块。
      '@media (max-width: 600px){' + [
        '.dfish{gap:12px}',
        '.dfish .page{grid-template-columns:minmax(0,1fr);gap:12px}',
        '.dfish .card{padding:11px 12px}',
        '.dfish .tabs{flex-wrap:nowrap;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;-webkit-overflow-scrolling:touch}',
        '.dfish .tabs::-webkit-scrollbar{display:none}',
        '.dfish .tabs .grow{display:none}',
        '.dfish .tab{flex:0 0 auto;height:36px;padding:0 13px;font-size:13px}',
        '.dfish .grid2{grid-template-columns:minmax(0,1fr)}',
        '.dfish .grid2.two{grid-template-columns:minmax(0,1fr)}',
        '.dfish .kv{grid-template-columns:auto minmax(0,1fr);gap:4px 10px}',
        '.dfish .form label{flex-direction:column;align-items:flex-start;gap:5px}',
        // 输入框的 width:100% 要配 border-box，否则 padding 和描边会把它顶出卡片右边。
        '.dfish input[type=text],.dfish input[type=number],.dfish input[type=time],.dfish input[type=date],.dfish select{box-sizing:border-box}',
        '.dfish input[type=text]{min-width:0;width:100%;height:38px;font-size:16px}',
        '.dfish input[type=number]{width:76px;height:38px;font-size:16px}',
        '.dfish input[type=time]{height:38px;font-size:16px}',
        '.dfish input[type=date]{height:38px;font-size:16px;max-width:100%}',
        '.dfish select{height:38px;font-size:16px;max-width:100%}',
        '.dfish textarea{min-height:88px;font-size:16px;line-height:22px}',
        '.dfish button{height:38px;padding:0 12px}',
        '.dfish .sw{width:46px;height:28px}',
        '.dfish .sw .knob{width:22px;height:22px}',
        '.dfish .sw.on .knob{left:20px}',
        '.dfish .step{width:38px;height:38px;font-size:16px}',
        '.dfish .chip{height:32px;padding:0 11px;font-size:12.5px}',
        '.dfish .pager button{height:32px}',
        '.dfish .seg>button{height:32px}',
        '.dfish .go{height:38px}',
        '.dfish .faq-btn{height:40px}',
        '.dfish details.adv>summary{min-height:36px;line-height:36px}',
        // 看过的视频：两列在 390 宽时每张只剩 ~170px，标题和来路标签挤成一团，回落单列。
        '.dfish .histgrid{grid-template-columns:minmax(0,1fr);gap:10px}',
        '.dfish .histtitle{font-size:13.5px;line-height:20px}',
        // 日期头那颗「只看这天」写的是行内 style（22px），要 !important 才抬得动。
        '.dfish .histdayhd button{height:32px!important;padding:0 10px!important;font-size:12px!important}',
        // 六列固定表：不缩字，改成整表横向滑动（外层就是 overflowX:auto 的盒子）。
        '.dfish .pressure-table{min-width:520px;table-layout:auto}',
        // 图表的 viewBox 是 680–750 宽，硬缩到 390 时轴字只剩 6–7px；给一条横向滑动的地板。
        '.dfish .chartscroll{overflow-x:auto;overflow-y:hidden;-webkit-overflow-scrolling:touch}',
        '.dfish .chartscroll>svg{min-width:620px}',
        // 月历：30px 格子排成 222px 宽在手机上够用但难点；窄屏撑满一行、格子抬到 34。
        '.dfish .calwrap{display:block!important;width:100%;box-sizing:border-box}',
        '.dfish .cal{grid-template-columns:repeat(7,minmax(0,1fr))!important;width:100%}',
        '.dfish .cal>button{height:34px!important;line-height:34px!important}',
        '.dfish .qrovl{padding:12px}',
        '.dfish .qrcard{padding:16px 14px 12px}',
        '.dfish .qrbtns button{height:40px}',
      ].join('') + '}',
    ].join('\n')

    // 图表在窄屏下不缩字，改成一条可横向滑动的画布（2026-12-01，手机适配）。
    // 包一层 div 而不是给 svg 加 overflow：svg 自己的 overflow 不产生滚动条。
    function chartBox(svg) {
      return h('div', { className: 'chartscroll' }, svg)
    }

    function useStyleOnce() {
      useEffect(() => {
        const current = document.querySelector(`style[data-tag="${CSS_TAG}"]`)
        if (current) {
          if (current.textContent !== CSS) current.textContent = CSS
          return
        }
        const el = document.createElement('style')
        el.setAttribute('data-tag', CSS_TAG)
        el.textContent = CSS
        document.head.appendChild(el)
      }, [])
    }

    // ---------------------------------------------------------------- 工具
    const esc = (s) => String(s == null ? '' : s)

    // ---------------------------------------------------------------- 月历
    // 「挑一个日子」的公共实现（2026-11-24，用户 m01923）：数据页的「每日报告」和
    // 上网页的「看过的视频」都要这一件东西。各写一份的话，灰格子、日期框、跨年翻月
    // 这些细节迟早会走样成两套；而且用户在两处看到的应该是同一个操作。
    //
    // 判据沿用日报那一次的结论（NN/g 的日期输入建议）：可选项过十个就不该再铺成一条
    // 长列表，日历负责「看得见哪天有」，输入框负责「知道是哪天直接写」。
    const CAL_WEEK = ['一', '二', '三', '四', '五', '六', '日']
    const calMonthOf = (d) => String(d || '').slice(0, 7)
    const calCell = {
      width: '30px', height: '28px', padding: 0, lineHeight: '28px',
      textAlign: 'center', fontVariantNumeric: 'tabular-nums',
    }
    function calShiftMonth(key, delta) {
      const m = /^(\d{4})-(\d{2})$/.exec(String(key || ''))
      if (!m) return ''
      const t = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + delta, 1))
      return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}`
    }
    function calMonthTitle(key) {
      const m = /^(\d{4})-(\d{2})$/.exec(String(key || ''))
      return m ? `${Number(m[1])} 年 ${Number(m[2])} 月` : ''
    }
    // 手打的日期先洗一遍：2026/9/3、2026.9.3、2026-9-3 都认；2 月 31 号不认。
    function calReadDay(raw) {
      const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(String(raw || '').trim())
      if (!m) return ''
      const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3])
      const t = new Date(Date.UTC(y, mo - 1, d))
      if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return ''
      return `${m[1]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    }

    /**
     * 一块月历面板：日期框 + 翻月 + 「最近」 + 七列格子（周一起）。
     *
     * @param {object} o
     *   days    能点的那几天（'YYYY-MM-DD'，从新到旧）——不在里面的日子一律灰着
     *   month   现在摊开哪个月（'YYYY-MM'）；空或非法时按 picked / days[0] 推
     *   picked  当前选中的那天（只用来标出来，没有就空着）
     *   setMonth 翻月用（受控：翻到哪个月由调用方记）
     *   onPick  点了有东西的那天
     *   busy / emptyTitle / haveTitle / inputTitle / prevTitle / nextTitle / recentTitle 文案
     *
     * 灰格子不是错，是「那天没有东西可看」——所以标题里要把原因说清，
     * 别让人以为是加载失败（2026-11-24，用户 m01579 的原话就是「点了没提示」）。
     */
    function calPicker(o) {
      const days = Array.isArray(o.days) ? o.days : []
      const have = new Set(days)
      const month = /^\d{4}-\d{2}$/.test(String(o.month || ''))
        ? String(o.month)
        : (calMonthOf(o.picked) || calMonthOf(days[0]))
      const first = /^\d{4}-\d{2}$/.test(month)
        ? new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1))
        : null
      const lead = first ? (first.getUTCDay() + 6) % 7 : 0
      const total = first
        ? new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
        : 0
      const cells = []
      for (let i = 0; i < lead; i += 1) cells.push(h('span', { key: `pad${i}`, style: calCell }))
      for (let d = 1; d <= total; d += 1) {
        const key = `${month}-${String(d).padStart(2, '0')}`
        if (!have.has(key)) {
          cells.push(h('span', {
            key,
            className: 'dim',
            title: o.emptyTitle,
            style: { ...calCell, opacity: '.35', cursor: 'default' },
          }, String(d)))
          continue
        }
        cells.push(h('button', {
          key,
          disabled: o.busy,
          title: o.haveTitle,
          onClick: () => o.onPick(key),
          style: key === o.picked
            ? { ...calCell, borderColor: 'var(--dsw-alias-state-business-primary)' }
            : calCell,
        }, String(d)))
      }
      return h('div', {
        className: 'calwrap',
        style: {
          display: 'inline-block', marginTop: '6px', padding: '8px 10px',
          border: '1px solid rgba(128,128,128,.28)', borderRadius: '8px',
        },
      },
        h('div', { className: 'row', style: { alignItems: 'center', flexWrap: 'wrap', gap: '6px' } },
          h('input', {
            // type=date 自带选择器和键盘：敲 20260903 或按年月日分段都能填。
            // 用 defaultValue + key：一边打一边重渲染时别把输入抹掉。
            // 2026-11-24（用户 m02329）：key 里带上「现在摊开哪个月」，框里只显示属于这个月的选中日。
            // 以前 key 只跟 picked 走，翻月之后框里还留着上个月的日期——
            // 「框里写着 11-20、月历已经是 2027 年 1 月」，两套真源，看着像坏了。
            key: `day-${month}-${o.picked}`,
            type: 'date',
            disabled: o.busy,
            defaultValue: calMonthOf(o.picked) === month ? String(o.picked) : '',
            min: days.length ? days[days.length - 1] : undefined,
            max: days.length ? days[0] : undefined,
            title: o.inputTitle,
            onChange: (e) => {
              const d = calReadDay(e.target.value)
              if (!d) return
              if (have.has(d)) o.onPick(d)
              else {
                // 写了一个没有东西的日子：跳到那个月，并让调用方说一句「那天没有」——
                // 只跳月不说话，人会以为点了没反应（2026-11-24，用户 m02329）。
                o.onMiss?.(d)
                o.setMonth(calMonthOf(d))
              }
            },
            style: { maxWidth: '170px' },
          }),
          h('button', { disabled: o.busy || !month, title: o.prevTitle, onClick: () => o.setMonth(calShiftMonth(month, -1)) }, '‹'),
          h('span', { style: { minWidth: '86px', textAlign: 'center' } }, calMonthTitle(month)),
          h('button', { disabled: o.busy || !month, title: o.nextTitle, onClick: () => o.setMonth(calShiftMonth(month, 1)) }, '›'),
          h('button', { disabled: o.busy || !days.length, title: o.recentTitle, onClick: () => o.setMonth(calMonthOf(days[0])) }, '最近')),
        h('div', {
          className: 'cal',
          style: {
            display: 'grid', gridTemplateColumns: 'repeat(7, 30px)',
            gap: '2px', marginTop: '6px', alignItems: 'center',
          },
        },
          ...CAL_WEEK.map((w) => h('span', { key: w, className: 'dim', style: { ...calCell, height: '20px', lineHeight: '20px' } }, w)),
          ...cells))
    }

    /**
     * 把质量指标渲染成两位小数。
     *
     * 为什么要有这个函数（2026-10-23，观测台空白页的根因）：
     *   宿主那边 `/state` 的 quality 不是数字，是带样本量的结构体
     *   `{ stability: { score, sample, worst }, consistency: { score, pairs }, novelty: { score, recent, older } }`
     *   （样本太少时故意不报裸分数，避免"看数字调性格"）。
     *   而这里原来写的是 `s.quality.stability.toFixed(2)` —— 对一个对象调 toFixed，
     *   React 渲染抛 TypeError，整节被错误边界吞掉，用户看到的就是**设置页一片空白**。
     *   所以这里同时接受数字和 `{score}` 两种形态，取不到就给 em dash，绝不再抛。
     */
    function q2(v) {
      const n = typeof v === 'number' ? v : Number(v && v.score)
      return Number.isFinite(n) ? n.toFixed(2) : '—'
    }

    /**
     * 「判断漂移」那一行的值：样本不够时不准印 0.00。
     *
     * 2026-10-26（用户 m05785「为什么剩下两个全是0」）：三个指标在样本不足时给的
     * 默认值原本被直接当成结果显示——没有判断时稳定 0.00、说话不足两条时一致 1.00、
     * 没有七天前的老话时新鲜 0.00。三个数里有两个是"还没法测"，不是"她很差"。
     * 现在把这种情况写成一句人话，数字只在真的能测时才印。
     */
    function bandOf(v) {
      return typeof v === 'string' ? v.trim() : ''
    }
    function qStability(v) {
      if (!v) return '—'
      // 2026-11-30（外部反馈「设置页还是 18 秒」）：稳定要跑 24 次全量派生，
      // 现在不在请求里现算了——先给上一份，或者让后台算完再回来。
      // 那两种情况都不是「样本不够」，不能印成「还没攒到判断」。
      if (v.pending) return '正在量（后台算，不挡页面；过一会儿再打开就有数）'
      const band = bandOf(v && v.band)
      // 2026-10-27（用户 m06350）：能测出来的时候，数字和判读一起给——只印那句
      // 「长在这些事上，抽掉一条少一块」，用户看不出到底是多少，以为没测。
      // 样本不够时才只给判读：那种 0.00 是默认值，不是测量结果，不能当数字印。
      if (!Number(v.sample ?? 0) || !Number(v.beliefs ?? 0)) return band || '还没攒到判断，测不出来'
      const n = Number(v.score)
      const num = Number.isFinite(n) ? n.toFixed(2) : '—'
      // 2026-11-07（issue #57）：只印均值，会把「平均动 3%、某一次动了 15%」写成一片安安静静。
      // 最大值明显高于均值时一并印出来——这两个数合起来才是这一行的全部事实。
      const w = Number(v.worst)
      const worst = Number.isFinite(w) && Number.isFinite(n) && w > n + 0.005 ? `（最大 ${w.toFixed(2)}）` : ''
      return band ? `${num}${worst} · ${band}` : `${num}${worst}`
    }
    function qConsistency(v) {
      if (!v) return '—'
      const pairs = Number(v.pairs ?? 0)
      if (!pairs) return '还没有跨阶段的话可比'
      const n = Number(v.score)
      return Number.isFinite(n) ? n.toFixed(2) : '—'
    }
    function qNovelty(v) {
      if (!v) return '—'
      const recent = Number(v.recent ?? 0)
      const older = Number(v.older ?? 0)
      if (!recent) return '最近一周没写下自己的话'
      if (!older) return '还没有七天前的老话可比'
      const n = Number(v.score)
      return Number.isFinite(n) ? n.toFixed(2) : '—'
    }

    // 给人看的大小：和 lib/backup.js 的 sizeText 同一个写法（1MB 以上写 MB，十进制，
    // 留一位小数、往上取，刚过上限的包不会显示成和上限一样大）。
    function mbText(bytes) {
      const n = Math.max(0, Number(bytes) || 0)
      if (n >= 1000000) return `${Math.ceil(n / 100000) / 10}MB`
      return `${Math.max(1, Math.ceil(n / 1000))}KB`
    }

    // 回执里的名单：最多列前 10 条，剩下的报个数。total 是真实条数（恢复接口只带前 200 条）。
    // 一下列几千条，一句回执就成了一大段；顺序由后端排好（丢了找不回来的 owner.json、日记这类在前）。
    function someOf(list, total) {
      const all = Array.isArray(list) ? list : []
      const n = Math.max(Number(total) || 0, all.length)
      const shown = all.slice(0, 10)
      return shown.join('、') + (n > shown.length ? `，还有 ${n - shown.length} 个没列出来，完整名单在备份文件的 skipped 里` : '')
    }

    // 没打进包的文件怎么说：有名字的照 someOf 列；事件流顶到恢复上限附近时，
    // 包里连说明行都写不下，后端只记了个数（skippedUnlisted），这几个单独说一句。
    // named 是有名字的真实条数（恢复接口的名单只带前 200 条）。
    function missingText(list, named, unlisted) {
      const listed = someOf(list, named)
      const n = Math.max(0, Number(unlisted) || 0)
      if (!n) return listed
      const why = '（再写就超过「从备份恢复」一次能收的大小）'
      return listed ? `${listed}；另有 ${n} 个连名字都写不进包里${why}` : `包里连它们的名字都写不下${why}`
    }

    // ---------------------------------------------------------------- 说明入口（原理页最上面那一条）
    //
    // 2026-11-16 用户 m03816：不要独立的「说明」页签，也不要设置页里那个搜索框——
    // 「而是一个点击跳转的超链接……点了之后，浏览器自动打开本地 html 页面」。
    // 所以 App 里只留一行：一句它在讲什么，加一个蓝链；整套说明在浏览器里看。
    //
    // 为什么这里敢用 <a target="_blank">（前两次都撞墙，两次都不是「再调调」能解决的）：
    //   · 链到插件自己的路由 → 桌面版 setWindowOpenHandler 对 http(s) 是 openExternal + deny，
    //     链接被甩给系统浏览器；而那道信任栅栏要的 cookie 是「按本次启动密钥签的」，
    //     只有 App 自己的 webContents 带着，浏览器里必然 401。
    //   · 链到 file:// → 同一个 handler 里 file: 既不 openExternal 也不放行，点了没反应。
    //   · 回环小站（lib/wikiserve.js）不一样：目标不是宿主的任何一条路由，是我们自己起的服务，
    //     只监听 127.0.0.1、只认 GET。浏览器打开它，就跟打开任何一个本地小站一样；
    //     Electron 看到 http(s) 就 openExternal，正好把这一下变成「系统浏览器打开」。
    //
    // 组件放在模块作用域：写在 FishSection 里，每次渲染都是新的函数身份，React 会当成
    // 另一个组件卸载重挂，每次都要重新取一遍 /wiki.data。
    function WikiLink() {
      const [info, setInfo] = useState(null)
      const [err, setErr] = useState('')
      const [saving, setSaving] = useState(false)
      const [saved, setSaved] = useState('')

      useEffect(() => {
        let alive = true
        jget('/wiki.data')
          .then((r) => {
            if (!alive) return
            setInfo(r)
            // 2026-12-18（审计 3F G25-06）：服务没起来时后端会带 error，别一直停在「正在准备地址」。
            if (r?.error) setErr(String(r.error))
          })
          .catch((e) => { if (alive) setErr(String(e?.message ?? e)) })
        return () => { alive = false }
      }, [])

      // 存一份能双击打开的 HTML：浏览器里当然也能「另存为」，但名字和位置得自己找；
      // 这一条是给「想发给别人 / 想留在本地」的人留的（用户 m02916 的 C 案还留着）。
      const saveHtml = async () => {
        setSaving(true)
        setSaved('')
        try {
          const r = await hostFetch(API + '/wiki', { headers: { accept: 'text/html' } })
          if (!r.ok) throw new Error('HTTP ' + r.status)
          const html = await r.text()
          const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = '大肥鱼说明.html'
          // 2026-12-18（审计 3F G24-12）：同 backupNow，Firefox 需要先挂到文档上再点。
          document.body.appendChild(a)
          a.click()
          a.remove()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
          setSaved('存好了，双击那个文件也能看。')
        } catch (e) {
          setSaved('没存成：' + (e?.message ?? e) + '。过一会儿再点一次。')
        } finally {
          setSaving(false)
        }
      }

      const url = typeof info?.url === 'string' ? info.url : ''
      const count = Array.isArray(info?.entries) ? info.entries.length : 0

      return h('div', { className: 'card', style: { margin: '0 0 12px' } },
        h('div', { style: { fontSize: '13px', fontWeight: 500, lineHeight: '20px' } },
          count ? S('wiki：界面上那些词和数，' + count + ' 条都在这一页') : S('wiki：界面上那些词和数，一条一条讲清')),
        h('div', { className: 'dim', style: { marginTop: '4px', lineHeight: '1.8' } },
          S('阶段怎么算、门要什么证据、疤是什么、劲儿从哪来、五个设置页各管什么、四十八张事件卡都在什么时候出。')),
        h('div', { style: { marginTop: '10px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          url
            ? h('a', { className: 'go', href: url, target: '_blank', rel: 'noreferrer' },
                S('在浏览器里打开'), h('span', { className: 'arrow' }, '↗'))
            : h('span', { className: 'dim' }, err ? '没拿到地址：' + err : '正在准备地址……一秒'),
          h('button', { onClick: saveHtml, disabled: saving, style: { fontSize: '12.5px' } },
            saving ? '正在存……' : '存一份 HTML')),
        saved ? h('div', { className: 'ok', style: { marginTop: '6px' } }, saved) : null)
    }

    // Browser credentials belong to the Host cookie jar. Never cache or copy
    // launch tokens, and never replay a write after an authentication failure.
    function hostFetch(url, init = {}) {
      return fetch(url, { ...init, credentials: 'same-origin', cache: 'no-store' })
    }

    function hostHttpError(response, payload = {}) {
      const hint = response.status === 401
        ? '（被信任栅栏拒绝：登录已失效，请从当前 DSH 的入口重新打开页面）'
        : response.status === 403 ? '（被信任栅栏拒绝：请在 App 内打开这一页，并检查宿主信任的地址）' : ''
      // 后端已经给了 error 时先摆它：否则界面上的第一眼永远是「HTTP 4xx」，
      // 真正的原因被挤到后面，读起来也重复（2026-12-10，用户 m01368）。
      const why = typeof payload.error === 'string' ? payload.error.trim() : ''
      const err = new Error(why
        ? `${why} —— HTTP ${response.status}${hint}`
        : `HTTP ${response.status}${hint}`)
      err.payload = payload
      err.status = response.status
      return err
    }

    async function jget(path) {
      const r = await hostFetch(API + path, { headers: { accept: 'application/json' } })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw hostHttpError(r, j)
      return j
    }

    async function jpost(path, body) {
      const r = await hostFetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-fish-webui': '1' },
        body: JSON.stringify(body == null ? {} : body),
      })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) throw hostHttpError(r, j)
      return j
    }

    function MemoryProviderControl({ backend }) {
      const [provider, setProvider] = useState(null)
      const [busy, setBusy] = useState(false)
      const [ask, setAsk] = useState(null)
      const [error, setError] = useState('')
const refresh = () => jget('/memory-provider').then(v => { setProvider(v); setError('') }).catch(err => setError(err.message))
      useEffect(() => { void refresh() }, [backend])
      const askFor = backend => {
        const row = provider?.providers?.find(item => item.id === backend)
        setAsk({ backend, label: row?.label || backend, tools: [...(row?.tools || [])] })
      }
      const change = async ({ backend, tools }) => {
        setBusy(true)
        try { setProvider(await jpost('/memory-provider', { backend, confirmed: true, approvedTools: tools })); setAsk(null); setError('') }
        catch (err) { setError(err.message); void refresh() }
        finally { setBusy(false) }
      }
      // 2026-12-10（PR #223 评审 4）：目标插件卸载后重试永远失败，得给一个受支持的出口。
      const abandon = async () => {
        if (!window.confirm(S('放弃这次没做完的迁移，回到 fish 自带记忆？会先按校验过的备份恢复日常记忆，再解冻。'))) return
        setBusy(true)
        try { setProvider(await jpost('/memory-provider', { action: 'abandon' })); setAsk(null); setError('') }
        catch (err) { setError(err.message); void refresh() }
        finally { setBusy(false) }
      }
      // 2026-12-10（PR #225 评审）：插件只能申请；确认/拒绝/解除暂停都由主人点。
      const act = async (action, requestId) => {
        const askText = action === 'confirm' ? S('确认这条插件请求？会按事务迁移日常记忆，并只放行列出的工具。')
          : action === 'deny' ? S('拒绝这条插件请求？') : S('只解除暂停、不恢复数据？')
        if (!window.confirm(askText)) return
        setBusy(true)
        try { setProvider(await jpost('/memory-provider', { action, requestId })); setError('') }
        catch (err) { setError(err.message); void refresh() }
        finally { setBusy(false) }
      }
      const providers = provider?.providers || []
      const target = ask?.backend === 'native' ? S('fish 自带记忆') : ask?.label
      const label = providers.find(row => row.id === provider?.backend)?.label || provider?.backend
      // 状态只用一个点 + 一句说明，不再摊成「日常记忆 / 记忆后端 / …」五行
      // （2026-12-12，用户 m11739）。
      const external = provider ? provider.backend !== 'native' : false
      const tone = !provider ? '' : provider.paused ? 'warn' : external ? (provider.connected ? 'on' : 'off') : 'on'
      const note = !provider ? S('正在读取记忆后端…')
        : provider.paused ? S('记忆迁移没做完；先重试或放弃迁移，再切换后端。')
        : external
          ? provider.connected
            ? `${S('日常记忆已经连到')} ${label}${S('；保存、整理和召回都走它。')}`
            : `${label} ${S('当前没连上；先刷新，或者切回自带记忆。')}`
          : providers.length
            ? S('自带记忆在本地；也可以连一个兼容的插件后端。')
            : S('自带记忆在本地；没检测到可连接的插件后端，这不影响使用。')
      return h('section', { className: 'card full mem-backend' },
        h('div', { className: 'mem-head' },
          h('div', { className: 'mem-title' },
            h('span', { className: `mem-dot ${tone}`, 'aria-hidden': 'true' }),
            h('h3', { className: 'mem-name' }, S('日常记忆')),
            h('span', { className: `mem-badge ${tone}` }, label && provider ? label : S('fish 自带记忆'))),
          h('button', {
            className: 'mem-refresh', type: 'button', disabled: busy, onClick: refresh,
            title: S('刷新连接状态'), 'aria-label': S('刷新连接状态'),
          }, '↻')),
        h('div', { className: 'mem-row' },
          h('label', { className: 'mem-pick' }, S('记忆后端'),
            h('select', { value: provider?.backend || 'native', disabled: busy || !provider,
              onChange: event => askFor(event.target.value) },
              h('option', { value: 'native' }, S('fish 自带记忆')),
              ...providers.map(row => h('option', { key: row.id, value: row.id, disabled: !row.compatible }, row.label)),
              provider && provider.backend !== 'native' && !providers.some(row => row.id === provider.backend)
                ? h('option', { value: provider.backend }, provider.backend) : null))),
        h('p', { className: 'hint', role: 'status' }, note),
        provider?.transfer?.phase === 'complete' ? h('p', { className: 'hint', style: { overflowWrap: 'anywhere' } }, `${S('已迁移')} ${provider.transfer.count} ${S('条记忆，备份保存在')} ${provider.transfer.backup}`) : null,
        provider?.lastError || error ? h('p', { className: 'err', role: 'alert' }, error || provider.lastError) : null,
        (provider?.paused && provider?.transfer) || (provider && provider.backend !== 'native')
          ? h('div', { className: 'mem-actions' },
            provider?.paused && provider?.transfer ? h('button', { type: 'button', disabled: busy, onClick: () => askFor(provider.transfer.to) }, S('重试迁移')) : null,
            provider?.paused && provider?.transfer ? h('button', { className: 'ghost', type: 'button', disabled: busy, onClick: abandon }, S('放弃迁移，回到自带记忆')) : null,
            provider?.paused ? h('button', { className: 'ghost', type: 'button', disabled: busy, onClick: () => act('resume') }, S('只解除暂停（不恢复数据）')) : null,
            external ? h('span', { className: 'hint' }, `${S('已批准工具')}：${(provider.approvedTools?.[provider.backend] || []).join('、') || S('无')}`) : null,
            external ? h('button', { className: 'ghost', type: 'button', disabled: busy, onClick: () => askFor(provider.backend) }, S('刷新工具授权')) : null) : null,
        ...(provider?.requests || []).map(row => h('div', { key: row.id, className: 'mem-req' },
          h('h4', null, `${S('插件请求')}：${row.label} → ${row.backend}`),
          h('p', { className: 'hint' }, `${S('备份目录')}：${row.backupDir}`),
          h('p', { className: 'hint' }, `${S('要放行的工具')}：${row.tools?.length ? row.tools.join('、') : S('无')}`),
          h('div', { className: 'mem-actions' },
            h('button', { type: 'button', disabled: busy, onClick: () => act('confirm', row.id) }, row.kind === 'disconnect' ? S('确认断开') : S('确认连接')),
            h('button', { className: 'ghost', type: 'button', disabled: busy, onClick: () => act('deny', row.id) }, S('拒绝'))))),
        ask ? h('div', { className: 'qrovl' }, h('div', { className: 'qrcard', style: { width: 'min(520px,92vw)', textAlign: 'left', borderRadius: '8px' }, role: 'dialog', 'aria-modal': 'true', 'aria-label': ask.backend === 'native' ? S('迁回 fish 并断开') : `${S('连接')} ${target}` },
          h('h4', null, ask.backend === 'native' ? S('迁回 fish 并断开？') : `${S('连接')} ${target}？`),
          h('p', null, S('先保存并验证备份，再迁移日常记忆；目标校验通过后删除源端日常记忆。两边一起切换保存、整理和召回。成长账本、身份和原文档案继续保留。')),
          h('p', { className: 'hint' }, ask.tools.length ? `${S('会放行的工具')}：${ask.tools.join('、')}` : S('不会放行任何工具。')),
          h('button', { type: 'button', disabled: busy, onClick: () => change(ask) }, busy ? S('正在迁移…') : ask.backend === 'native' ? S('确认迁回并断开') : S('确认连接')),
          h('button', { className: 'ghost', type: 'button', disabled: busy, onClick: () => setAsk(null) }, S('取消')))) : null)
    }

    function UpdateChannelControl({ onChange }) {
      const [channel, setChannel] = useState('release')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      useEffect(() => { jget('/update/channel').then(value => setChannel(value.channel)).catch(value => setError(value.message)) }, [])
      return h('div', null,
        h('label', null, S('更新通道'), h('select', { value: channel, disabled: busy, onChange: async event => {
          setBusy(true)
          try { const value = await jpost('/update/channel', { channel: event.target.value }); setChannel(value.channel); setError(''); onChange?.() }
          catch (value) { setError(value.message) }
          finally { setBusy(false) }
        } }, h('option', { value: 'release' }, 'release'), h('option', { value: 'beta' }, 'beta'))),
        error ? h('p', { role: 'alert' }, error) : null)
    }

    // GitHub 商标小图（官方 mark 的官方路径，16×16 视觉尺寸）。
    // 为什么内联而不是引外链：设置页不该为了一个图标去等网络，
    // 而且插件里引远程图 = 用户一打开设置就往外发请求。
    const ghMark = h('svg', {
      width: '16', height: '16', viewBox: '0 0 16 16', 'aria-hidden': 'true',
      style: { marginRight: '6px', verticalAlign: '-3px', flex: '0 0 auto' },
    },
      h('path', {
        fill: 'currentColor',
        d: 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z',
      }))

    // ---------------------------------------------------------------- 组件
    function FishSection() {
      useStyleOnce()
      const [state, setState] = useState(null)
      // 每次拿到 /state 都刷新一次；固定文案由 S() 在渲染时取当前值。
      // 「他」在配置里合法，但界面守卫会扫字符串；这里用转义，避免误判。
      const SELF_HE = '\u4ed6'
      const sp = state?.config?.self?.pronoun
      SELF_SHE = sp === '祂' ? '祂' : sp === SELF_HE ? SELF_HE : '她'
      const [beliefs, setBeliefs] = useState(null)
      const [diary, setDiary] = useState(null)
      const [browse, setBrowse] = useState(null)
      const [reports, setReports] = useState({ dates: [], date: null, md: '' })
      const [inbox, setInbox] = useState(null)
      const [home, setHome] = useState(null)
      const [asks, setAsks] = useState(null)
      const [askMsg, setAskMsg] = useState('')
      // 梦（2026-10-30 m02837，本机实验 A 案）：只在 .dev 下才取得到，公开版 404。
      const [dreams, setDreams] = useState(null)
      const [mem, setMem] = useState(null)
      // 规则与解禁（R3，2026-10-24）：四层规则 + 她提上来的那一张申请
      const [rules, setRules] = useState(null)
      const [st, setSt] = useState(null)
      const [rotateAfter, setRotateAfter] = useState(120)
      // 换新会话时带几轮原话过去（0 = 不带）。默认 3（2026-11-17 用户 m04639）。
      const [carryTurns, setCarryTurns] = useState(3)
      const [docBudget, setDocBudget] = useState(3800)
      // 0.9.7 T1：身份段里摆不摆「你最近说过的几句话」（默认开）
      const [echoOn, setEchoOn] = useState(true)
      const [beliefsShown, setBeliefsShown] = useState(3)
      // 旁听（A2，2026-10-30）：每几轮记一句你说过的话（0 = 不记）
      const [hearEvery, setHearEvery] = useState(3)
      // 记忆图（2026-11-26）：原来是「记忆体检」那颗「查一下」按钮，现在换成打开整页图，
      // 体检的数挪进那一页的「体检」页签。这里只存回环小站给的地址。
      const [mapUrl, setMapUrl] = useState('')
      const [mapErr, setMapErr] = useState('')
      const [toolsAllowText, setToolsAllowText] = useState('')
      // 白名单里那些工具的处境句草稿（2026-12-05，issue #208）：一行一条 `名字=一句话`。
      // 只影响她读到的处境，不改变能调什么。
      const [toolsHintsText, setToolsHintsText] = useState('')
      const [toolsRestrict, setToolsRestrict] = useState(true)
      // 白名单草稿态（2026-10-24，用户要求）：输入框里的字先不提交，
      // 点「保存设置」才写盘——否则敲一半就被页面其它地方的保存带上去，拼错一个字母整条收窄失效。
      const [toolsAllowSaved, setToolsAllowSaved] = useState([])
      const [toolsKnown, setToolsKnown] = useState(null)
      // 看得见、但收窄挡不住的那些（own 层，比如 dsh-ops 的 ops_*）。白名单放行 = 守卫放行。
      const [toolsOwnLayer, setToolsOwnLayer] = useState([])
      // 这个进程里被兜底守卫真挡下来的工具（2026-11-04，issue #20）。
      // 进来之前它只活在日志里——而她答「这件事我做不到」的时候，用户唯一的线索就是这里。
      const [toolsBlocked, setToolsBlocked] = useState([])
      // 她自己本来就有的那几件（服务端给的真名单，不是界面硬编码）。
      const [toolsHerTools, setToolsHerTools] = useState([])
      // 只在特定场合才交给她的那几件（比如出门才用得上的 bring_back）。
      // 它们也是她的工具，只是不在家里的工具面里——单列一组，别让它们看起来像丢了。
      const [toolsHerScene, setToolsHerScene] = useState([])
      // 工具分组的展开状态（2026-11-04，用户反馈）：真机上一百多个名字全摊开，
      // 等于没有界面。默认全收起来，点哪个前缀才展开哪一组。
      const [toolsOpenFams, setToolsOpenFams] = useState({})
      const [toolsSaveNote, setToolsSaveNote] = useState('')
      const [toolsSaveErr, setToolsSaveErr] = useState('')
      // 运行日志（2026-10-24）：只在点开时才读，不参与 30 秒轮询。
      const [logTail, setLogTail] = useState(null)
      const [logBusy, setLogBusy] = useState(false)
      // 备份与恢复（2026-10-25）：只在数据页用，不进轮询。
      const [backupBusy, setBackupBusy] = useState(false)
      const [backupMsg, setBackupMsg] = useState('')
      // 迁移工作区（2026-10-28，用户 m06510）
      const [moveBusy, setMoveBusy] = useState(false)
      const [moveMsg, setMoveMsg] = useState('')
      const [moveAsk, setMoveAsk] = useState(false)
      const [moveTarget, setMoveTarget] = useState('')
      const [moveInfo, setMoveInfo] = useState(null)
      let topEl = null
      const [sayText, setSayText] = useState('')
      const [said, setSaid] = useState([])
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState('')
      const [note, setNote] = useState('')
      // 设置界面重做（2026-10-23）：当前页 + 新增的几个环境项
      const [tab, setTab] = useState('now')
      // 连续记忆开关（默认关）与判决账；都放 tab 后，保住按下标找 tab 的测试（2026-12-05）。
      const [soulOn, setSoulOn] = useState(false)
      const [decisions, setDecisions] = useState(null)
      const [decisionsBusy, setDecisionsBusy] = useState(false)
      const [moodOn, setMoodOn] = useState(false)
      const [sceneOn, setSceneOn] = useState(false)
      const [pressure, setPressure] = useState(null)
      const [structureExperiment, setStructureExperiment] = useState({})
      const [requestExperiment, setRequestExperiment] = useState({})
      const [capacityExperiment, setCapacityExperiment] = useState({})
      const [pressureTab, setPressureTab] = useState('current')
      const [pressureOpen, setPressureOpen] = useState(false)
      const [pressureRefresh, setPressureRefresh] = useState(0)
      const [showPressureIds, setShowPressureIds] = useState(false)
      const [showUncheckedPressure, setShowUncheckedPressure] = useState(false)
      const [pressureSaving, setPressureSaving] = useState(false)
      const [pressureSelectionError, setPressureSelectionError] = useState(false)
      const [compositeExperiment, setCompositeExperiment] = useState({})
      const [trendConfig, setTrendConfig] = useState({})
      const [trendData, setTrendData] = useState({})
      const [trendLoading, setTrendLoading] = useState(false)
      const [trendFocus, setTrendFocus] = useState(null)
      async function selectPressureSession(id, selected) {
        setPressureSaving(true)
        setPressureSelectionError(false)
        try {
          await jpost('/session-pressure', { id, selected })
          setPressureRefresh(value => value + 1)
        } catch {
          setPressureSelectionError(true)
        } finally { setPressureSaving(false) }
      }
      useEffect(() => {
        if (tab !== 'memory' || !pressureOpen) return
        let active = true
        let inFlight = false
        async function refresh() {
          if (!active || inFlight || document.visibilityState === 'hidden') return
          inFlight = true
          try {
            let result = await jget('/session-pressure?composite=1')
            if (active) setPressure(result)
            while (active && document.visibilityState !== 'hidden' && result?.usage?.pendingCount > 0) {
              result = await jget('/session-pressure?wait=1&composite=1')
              if (active) setPressure(result)
            }
          } catch {
            if (active) setPressure({ failed: true })
          } finally { inFlight = false }
        }
        document.addEventListener('visibilitychange', refresh)
        void refresh()
        const poll = setInterval(refresh, 5000)
        return () => {
          active = false
          clearInterval(poll)
          document.removeEventListener('visibilitychange', refresh)
        }
      }, [tab, pressureOpen, pressureRefresh])
      // 记忆图的地址：只在打开「记忆」那一页时取（回环小站的端口可能回退到随机端口，
      // 所以不能像原来那样把 17322 写死在链接里）。小站是插件启动时异步监听的，
      // 头一秒可能还没起来——那就再问几次，别让人卡在「没起来」那一行上。
      // 2026-12-03：地址里带着这次启动的口令（lib/mapserve.js），插件重启以后旧地址就作废了。
      // 所以一离开「记忆」页就把地址扔掉，下次进来现取一份，不让人点着一个过期的链接撞 403。
      useEffect(() => {
        if (tab !== 'memory') {
          setMapUrl('')
          setMapErr('')
          return
        }
        if (mapUrl) return
        let alive = true
        let timer = null
        let tries = 0
        let lastErr = ''
        const ask = async () => {
          try {
            const r = {url:''}; if(alive){setMapErr('独立星图在 XM 预览中未启用。');return}
            if (!alive) return
            if (r?.url) { setMapUrl(r.url); setMapErr(''); return }
          } catch (e) {
            lastErr = String(e?.message || e)
          }
          if (!alive) return
          if (tries++ < 10) { timer = setTimeout(ask, 500); return }
          // 问满了十一次还是没有，才把原因摆出来——中途抢着报错会闪一下又变回链接。
          if (lastErr) setMapErr(lastErr)
        }
        void ask()
        return () => { alive = false; if (timer != null) clearTimeout(timer) }
      }, [tab, mapUrl])
      // 恢复撞上碎字文件时，后端回的「要你拿主意」那张清单（issue #65）：{ obj, files, count }。
      // 放在 tab 后面（上面的规矩）：测试按下标找 tab，别把它挤走。
      const [restoreBad, setRestoreBad] = useState(null)
      // 这几个放在 tab 后面：测试按下标找 tab（test/client.test.mjs），别把它挤走。
      // 这一局收窄真在管的那两份（/tools 的 allowNow / effective，issue #69 第 9 条）。
      // 她自己的工具按它分成「在手上」和「这一局不在手上」；null = 不知道，或收窄这一局没在管。
      const [toolsAllowNow, setToolsAllowNow] = useState(null)
      const [toolsEffective, setToolsEffective] = useState(null)
      // /tools 读没读成：'' 还没回来、'ok' 读到了、'fail' 没读成。
      // 拿不到名单要照实说，不能说成「她还没开过会话」。
      const [toolsLoad, setToolsLoad] = useState('')
      // /tools 回没回 allowNow 这一栏（回 null 也算回了）：没回就不知道这一局收窄在不在管，
      // 工具卡只能按开关说。skippedSure 跟自检同一个判据：false 时没下给 restrict 的名字
      // 说不准在不在她手上（宿主没给 visible），null = 还没真下过。
      const [toolsRunKnown, setToolsRunKnown] = useState(false)
      const [toolsSkippedSure, setToolsSkippedSure] = useState(null)
      const [growthDaysUi, setGrowthDaysUi] = useState(30)
      const [diaryKeep, setDiaryKeep] = useState(0)
      const [browseDeepRead, setBrowseDeepRead] = useState(6)
      // 评论区里别人的话（2026-10-24，用户 m02454）：默认开，每次最多留 1 条。
      const [browseVoices, setBrowseVoices] = useState(true)
      // 群聊里的话（认识人 S2，2026-11-23，用户 m03903）：两颗都默认关。
      // 上面那颗记的是**她自己的话**；下面那颗记的是**别人的话**——
      // 后者写进事件流就撤不回来，文案里必须把这件事说在明面上。
      const [peopleHerWords, setPeopleHerWords] = useState(false)
      const [peopleOthersWords, setPeopleOthersWords] = useState(false)
      const [videoOn, setVideoOn] = useState(true)
      const [videoPerDay, setVideoPerDay] = useState(2)
      const [videoFrames, setVideoFrames] = useState(9)
      const [avoidMinDur, setAvoidMinDur] = useState(60)
      const [avoidMids, setAvoidMids] = useState('')
      const [sleepEvery, setSleepEvery] = useState(7)
      const [sleepKeep, setSleepKeep] = useState(12)
      // 生长环境（可编辑的那几项）
      const [absent, setAbsent] = useState(2)
      const [diaryVisible, setDiaryVisible] = useState(false)
      const [diaryEnabled, setDiaryEnabled] = useState(true)
      const [wakes, setWakes] = useState(1)
      const [eventsPerDay, setEventsPerDay] = useState(1)
      // 对话热窗（2026-11-15，用户 m00829）：他刚说完话的这几分钟里不叫醒。
      const [quietMin, setQuietMin] = useState(10)
      const [questionsPerDay, setQuestionsPerDay] = useState(1)
      // 主动说话（0.8.1 本机实验，.dev 专属）：她自己决定要不要开口。频率是上限，不是要求。
      const [proactiveOn, setProactiveOn] = useState(false)
      const [proactiveMax, setProactiveMax] = useState(2)
      // 2026-11-22（用户 m00851）：这个值现在按分钟存，默认 360（6 小时）。
      // 变量名还叫 Idle，是为了不把这条链上几十处引用一起翻掉。
      const [proactiveIdle, setProactiveIdle] = useState(360)
      // 「安静多久才搭话」停手 700ms 再存（issue #69）：等待中的那次，和盘上现在的值
      const proactiveIdleTimer = useRef(null)
      const proactiveIdleSaved = useRef(null)
      const [proactiveTools, setProactiveTools] = useState('')
      const proactiveToolsTimer = useRef(null)
      const [proactiveCompact, setProactiveCompact] = useState(true)
      const [proactiveSeen, setProactiveSeen] = useState(true)
  const [doingOn, setDoingOn] = useState(false)
  const [interestGateOn, setInterestGateOn] = useState(false)
  const [doingPerDay, setDoingPerDay] = useState(1)
  // 2026-11-23（用户 m05101）：周上限；0 = 不限。
  const [doingPerWeek, setDoingPerWeek] = useState(3)
  const [doingClasses, setDoingClasses] = useState('')
  const doingClassesTimer = useRef(null)
  // 2026-11-23（用户 m01320）：她一天最多留几版，含当天第一版。
  const [worksVersionsPerDay, setWorksVersionsPerDay] = useState(2)
  // 2026-11-23（用户 m01616）：旧版要不要留着；默认留着，关掉就只留最后一版。
  const [worksKeepVersions, setWorksKeepVersions] = useState(true)
      // 2026-11-05（用户 m02634）：梦 / 主动性 / 兴趣 三个开关，默认全开。
      const [driveOn, setDriveOn] = useState(true)
      const [interestOn, setInterestOn] = useState(true)
      const [dreamEnabled, setDreamEnabled] = useState(true)
      const [cue, setCue] = useState({})
      // 空醒开关（0.9.0 公开）：醒来时没派活、桌上也没东西，她可以自己找点事做。
      const [selfWakeOn, setSelfWakeOn] = useState(true)
      const [avoidText, setAvoidText] = useState('')
      // 刷站（全是环境参数：她今天能不能出门、一次看见几条，不是她爱看什么）
      const [browseOn, setBrowseOn] = useState(true)
      // 2026-11-07（用户 m00365）：两颗开关是两件事——
      //   biliOn  = 她能不能自己出门看 B 站（bili_look / bili_watch / bili_speak）
      //   browseOn = 家里要不要按时间替她逛（安静刷，只记账不叫醒）
      const [biliOn, setBiliOn] = useState(true)
      // 2026-11-13（用户 m04422）：读字幕单独一颗开关。和上网总闸分开——
      // 可以让她看标题、看画面，但不想让她把整条视频的台词读下来。
      const [subOn, setSubOn] = useState(true)
      const [browsePerDay, setBrowsePerDay] = useState(1)
      // 自动整理往回看几天（2026-12-05，issue #208）：默认 7，服务端会夹到 1–60。
      const [browsePendingDays, setBrowsePendingDays] = useState(7)
      const [browseTopN, setBrowseTopN] = useState(4)
      const [browseDanmaku, setBrowseDanmaku] = useState(6)
      // 请求节奏（issue #5）：服务器/机房 IP 需要放慢，家宽可以更快
      const [biliMinGap, setBiliMinGap] = useState(800)
      const [biliJitter, setBiliJitter] = useState(500)
      // 桌面提醒（P3-3 重写）：默认关，由他自己打开
      const [notifyOn, setNotifyOn] = useState(false)
      // 浏览器通知权限 + 弹不出来时的页面内气泡
      const [notifyPerm, setNotifyPerm] = useState('default')
      const [bubble, setBubble] = useState('')
      // 在 B 站说话（P4）：默认关。这是唯一会动她账号的功能。
      const [commentOn, setCommentOn] = useState(false)
      const [commentPerDay, setCommentPerDay] = useState(1)
      const [commentReplyPerDay, setCommentReplyPerDay] = useState(2)
      const [commentReplyTo, setCommentReplyTo] = useState(true)
      const [commentScanMin, setCommentScanMin] = useState(30)
      const [cm, setCm] = useState(null)
      // 有人 @ 她（2026-11-11）：默认关。这是别人在 B 站点名找她，不是她发东西。
      const [atOn, setAtOn] = useState(false)
      const [atEveryMin, setAtEveryMin] = useState(5)
      const [atPerDay, setAtPerDay] = useState(20)
      const [atOthers, setAtOthers] = useState(true)
      const [atOwnerWake, setAtOwnerWake] = useState(true)
      const [atStatus, setAtStatus] = useState(null)
      // B 站登录态（2026-11-12）：设置页打开时问一次，过期就在「上网」页亮红条。
      const [biliState, setBiliState] = useState(null)
      // 桥接投递口（2026-11-19，用户 m00805）：给外部桥用的本机口子，默认关。
      // 0 = 不开。填了端口就当场起来（/config 的保存分支会热更新），不用重启。
      const [bridgePort, setBridgePort] = useState(0)
      const [bridgeUrlLive, setBridgeUrlLive] = useState('')
      // 端口输入防抖/回读用：保存前的输入只留在界面上，不逐键打后端。
      const bridgePortTimer = useRef(null)
      const bridgePortSaved = useRef(0)
      // 桥建会话的目录（1.1.4）：列在这里的目录里，桥直接 append 的 kind:user 会被认领并记账。
      const [bridgeDirsText, setBridgeDirsText] = useState('')
      // 群聊场景隐私保护（2026-12-04，用户 m01166）：`null` = 没配过（按自动走），true/false = 他说了算。
      // privAuto 是服务端算好的「自动会不会开」，只在 privShared 为 null 时用来决定开关的亮灭。
      const [privShared, setPrivShared] = useState(null)
      const [privOnlyGroup, setPrivOnlyGroup] = useState(false)
      const [privAuto, setPrivAuto] = useState(false)
  // 1.1.4（用户 m04091）：在说话、却没被认成她的会话。只在设置页提示，不进事件流。
  const [unclaimed, setUnclaimed] = useState([])
  // 1.1.4：一次性提示（升级后第一次打开插件页看一次）。
  const [notices, setNotices] = useState([])
      // 时段（2026-10-23 加）：醒来 / 上网 / 说话，三段各自可调
      // 醒来时段可以是多段（2026-11-30，用户 m01985）：中午一段、晚上一段，
      // 各段按长度分配定时醒来。第一段同时写回老字段 `window`，老读取点照旧。
      const [wakeSegs, setWakeSegs] = useState([['20:00', '23:00']])
      // 改一段里的开始（k=0）或结束（k=1）
      const setWakeSegAt = (i, k, v) => setWakeSegs((list) => list.map((s, j) => (j === i ? (k === 0 ? [v, s[1]] : [s[0], v]) : s)))
      // 上网时段没单独配 = 跟着醒来时段（issue #86 第 2 条），所以初值就是醒来那两个数
      const [browseFrom, setBrowseFrom] = useState('20:00')
      const [browseTo, setBrowseTo] = useState('23:00')
      const [commentFrom, setCommentFrom] = useState('20:00')
      const [commentTo, setCommentTo] = useState('23:00')
      // 重置
      const [resetInfo, setResetInfo] = useState(null)
      const [resetAsk, setResetAsk] = useState(false)
      // 2026-11-28（外部报告）：重开的回执与「排好了、还没搬」的状态。
      // 回执原来走页顶的 note（数据页最后一张卡，滚不到）——现在放进重置卡里。
      const [resetMsg, setResetMsg] = useState(null) // { tone: 'ok' | 'warn' | 'err', text }
      const [resetPending, setResetPending] = useState(null)
      // 导入别人养过的大肥鱼（2026-10-27，用户 m03170）
      const [importInfo, setImportInfo] = useState(null)
      const [importText, setImportText] = useState('')
      const [importAsk, setImportAsk] = useState(false)
      const [importBusy, setImportBusy] = useState('')
      const [importNote, setImportNote] = useState('')
      // 看过什么 / 自检 / 风控（2026-10-23 加）
      const [hist, setHist] = useState({ groups: [], total: 0 })
      // 2026-11-07（用户反馈）：初值从 localStorage 读回来，别再写死 14。
      const [histDays, setHistDays] = useState(readHistDays)
      // load() 的依赖是空数组，闭包里永远只有挂载时那个 histDays——凡是「现在这个天数」
      // 都得走 ref，不能直接读 state（改了也读不到）。
      const histDaysRef = useRef(histDays)
      // 当前选的天数没读到时的原因（issue #69）。这时列表里留着的要么是别的天数的、
      // 要么什么都没有，都不能当成「共 0 天」「还没有记录」摆出来。
      const [histErr, setHistErr] = useState('')
      // 列表对应的天数和关键词。只有重读同一份记录失败时才保留上次的结果。
      const histShown = useRef(null)
      const [checks, setChecks] = useState(null)
      const [checking, setChecking] = useState(false)
      const [risk, setRisk] = useState(null)
      // 你不在的时候（2026-10-23 加）
      const [away, setAway] = useState(null)
      // 设置界面 2.0（2026-10-24）：观看历史分页 + 报告默认收起
      const [histPage, setHistPage] = useState(0)
      const [showReport, setShowReport] = useState(false)
      // 每日报告的日子入口（2026-11-24，用户 m01711）：月历摊开没有、摊在哪一个月。
      const [reportOpen, setReportOpen] = useState(false)
      const [reportMonth, setReportMonth] = useState('')
      // 看过的视频：搜索词 / 挑中的那一天 / 月历摊开没有 / 摊在哪个月
      // （2026-11-24，用户 m01923：记录攒到几百条之后，「查多久」那一颗已经不够用了）
      const [histQ, setHistQ] = useState('')
      const [histPick, setHistPick] = useState('')
      const [histOpen, setHistOpen] = useState(false)
      const [histMonth, setHistMonth] = useState('')
      // 常见问题解答（2026-10-28 用户 m00416）：改成就地展开，不再开新窗口（见 feedbackPage 前的注释）
      const [faq, setFaq] = useState(null)
      const [faqOpen, setFaqOpen] = useState(false)
      const [faqNote, setFaqNote] = useState('')
      // 主人是谁 + B 站登录（2026-10-23 加）
      const [ow, setOw] = useState(null)
      const [owMid, setOwMid] = useState('')
      const [owName, setOwName] = useState('')
      const [owCookie, setOwCookie] = useState('')
      const [atOwner, setAtOwner] = useState(true)
      const [owNote, setOwNote] = useState('')
      // 2026-11-06（用户反馈）：领养人两格原来只有「B 站登录 → 粘贴 cookie」页签底部那一颗保存键，
      // 停在「领养人验证」这一组里根本找不到保存路径，停在扫码页签里那颗键更是连渲染都不渲染。
      // 这一组现在自带一颗，提示也写在这一组里，不再借用下面 cookie 那行的 owNote。
      const [owIdNote, setOwIdNote] = useState('')
      // 扫码登录（2026-11-01）：浮层里的这张码。
      // qr 只在浮层开着的时候有值；关掉就 drop，宿主那边攥着的 cookie 一起忘掉。
      const [owTab, setOwTab] = useState('qr')
      const [qr, setQr] = useState(null)
      const [qrBusy, setQrBusy] = useState(false)
      const [qrNote, setQrNote] = useState('')
      const [qrLeft, setQrLeft] = useState(0)
      // 数据文件夹的真路径。**只在内存里用，不上屏**（用户 m03440）。
      const [dataPaths, setDataPaths] = useState(null)
      // 自动备份（2026-11-14，用户 m00002）：定时把同一份包存进数据文件夹的 backups/。
      // 三个设置项走 patchGroup('backup', …) 单独提交，不挤进 buildConfig 那张整表——
      // 自动保存那条 useEffect 每 700ms 会比一次 cfgSig，多塞三项会让别的页签也跟着重发。
      const [backupOn, setBackupOn] = useState(true)
      const [backupEvery, setBackupEvery] = useState(1)
      const [backupKeep, setBackupKeep] = useState(2)
      const [autoBackupResult, setAutoBackupResult] = useState('')
      const [backupScope, setBackupScope] = useState({ coreOnly: false, extras: [] })
      // 自动备份默认不带附件（2026-11-15，用户 m01641）。
      const [backupSkipAttachments, setBackupSkipAttachments] = useState(true)
      // 自动备份与云端带不带凭据，默认不带（2026-11-16，用户 m00712）。
      const [backupSecrets, setBackupSecrets] = useState(false)
      // 范围用 ref 记一份：开关的 onChange 拿到的是上一次渲染的 backupScope，
      // 连点两个勾选时后一个会把前一个覆盖掉。
      const backupScopeRef = useRef({ coreOnly: false, extras: [] })
      const [autoState, setAutoState] = useState(null)
      // 云端备份（2026-11-14，用户 m01090）：本地存完再往用户自己的云上送一份。
      // 目标是一张列表，每个目标自己带开关——挂一个不影响别的，这就是降级的最小单位。
      const [cloudState, setCloudState] = useState(null)
      const [cloudOn, setCloudOn] = useState(false)
      const [cloudEvery, setCloudEvery] = useState(1)
      const [cloudKeep, setCloudKeep] = useState(3)
      const [cloudEncrypt, setCloudEncrypt] = useState(true)
      const [cloudLatestUp, setCloudLatestUp] = useState(false)
      const [cloudBusy, setCloudBusy] = useState(false)
      const [cloudMsg, setCloudMsg] = useState('')
      // 开关为什么打不开。单独一个 state，因为这句话要贴在开关**正下方**——云端这一层
      // 很长，塞在卡片最底下那句 cloudMsg 里，用户点了开关只看到它纹丝不动，等于没提示
      // （2026-11-14 用户反馈「关了之后点不开」）。
      const [cloudGate, setCloudGate] = useState('')
      const [cloudPass, setCloudPass] = useState('')
      // 正在编辑的目标：null=没展开；{id, kind, ...} 是一条草稿。
      // 新加的和改原来的共用这一份草稿，「还没存就测」也发它。
      const [cloudDraft, setCloudDraft] = useState(null)
      // 「加一个」下拉当前选中的类型。
      // 2026-11-14 用户反馈：一进页面下拉里明明显示着「一个文件夹」，按钮却是灰的，
      // 得先切到别的再切回来才行。原因是 state 初值是空串，而 select 的 value='' 不匹配
      // 任何 option 时浏览器会把第一项**画**出来——看着像选中了，值其实还是空的。
      // 所以这里不再拿裸 state 判禁用，取「用户选过就用他选的，没选过就用列表第一项」。
      const [cloudNewKind, setCloudNewKind] = useState('')
      const kindChosen = cloudNewKind || (cloudState?.kinds ?? [])[0]?.kind || ''
      // 「看云上那几份」：点开才去问，不在首屏拉——灾后换机才会用到，平时白花一次网络。
      const [cloudRemote, setCloudRemote] = useState(null)
      // 2026-11-16 issue #145：点完就把结果滚到眼前，并且让点的那颗按钮说清自己在忙。
      // 之前结果渲染在目标列表之后、按钮只加 disabled，点完看起来像没反应。
      const cloudRemoteRef = useRef(null)
      const [cloudRemoteLoading, setCloudRemoteLoading] = useState('')
      useEffect(() => {
        if (cloudRemote && cloudRemoteRef.current) {
          cloudRemoteRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
        }
      }, [cloudRemote])
      // 云端那一段默认折叠（2026-11-14 用户 m03310：「默认折叠，只保留标题，点击打开后再显示详细设置」）。
      // 理由：云端有七八个字段、一张目标列表、口令区，一进来全摊开，会把上面「手动/自动备份」
      // 挤到一屏之外——多数人根本不用云端，先看见的应该是那两层。
      const [cloudOpen, setCloudOpen] = useState(false)
      // 「删」要按两下（2026-11-14 用户 m03925：一排五颗小按钮，他点着点着把云端目标删了都说不清点了哪颗）。
      // 第一下只把这一行的那颗变成「真的删掉」，第二下才动手；点别处/换行就复原。
      // 「先停一停」已经有退路（再点一下「继续往这里送」就回来），只有删是不可逆的，所以只给删加这一步。
      const [cloudDelConfirm, setCloudDelConfirm] = useState('')
      // 每一处的动作收进一颗「管理这一处」后面（2026-11-14 用户 m04053：
      // 「不要拿几个按钮，其次是隐藏那几个按钮，因为真的是一头雾水」）。
      // 五颗并排等于让人先猜一遍每颗是什么；现在默认只有一颗，点开才是一列**带整句说明**的动作。
      const [cloudManage, setCloudManage] = useState('')
      // 头像（2026-10-24）：插件不自带任何图片，谁用谁自己传一张
      const [avatarV, setAvatarV] = useState(0)
      const [avatarPresent, setAvatarPresent] = useState(false)
      const [avatarBytes, setAvatarBytes] = useState(0)
      const [avatarBusy, setAvatarBusy] = useState(false)
      const [avatarNote, setAvatarNote] = useState('')
      // 自动保存（2026-10-24 用户）：设置项改完就生效，不再需要滚到底点保存。
      const [autoNote, setAutoNote] = useState('')
      // 保存回执和保存失败是两件事，不许挤成一行（2026-10-29 用户：这两句没有联系，
      // 也不属于同类型的提示）。回执只是「存到了」的一句确认，两秒半自己消失；
      // 失败是一个要处理的状态，放在页签栏上方，一句人话 + 一行技术信息，自己点掉。
      // 尤其不能让失败去占「改完就生效」那条说明的位置——两句摆在一起自相矛盾。
      const [saveFail, setSaveFail] = useState('')
      // 这次失败是不是数字越界。失败框按这一次失败的原因选那句人话，不在渲染时现查输入框：
      // 越界的数还停在框里时，开关那几条单独提交也可能因为断网失败，那时说「数超出范围」就说错了原因。
      const [saveFailRange, setSaveFailRange] = useState(false)
      const failSave = (msg, range = false) => { setSaveFailRange(range); setSaveFail(msg) }
      const failRange = (bad) => failSave(`「${bad}」这个数不在允许范围里，所以没有写进去。`, true)
      // 2026-11-15（用户 m00274）：数字框被收进上下限时必须说一句。
      // 原来只在离开框时悄悄把 999 改成 12，用户看到数字自己变了，却不知道填的那个数没存进去。
      const [numNote, setNumNote] = useState('')
      const numNoteTimer = useRef(null)
      // 保存时被跳过的工具名（2026-10-31，issue #14 @ming-fish）。
      // 服务端不再因为一个「这台机器上没有的名字」把整张表拒掉，而是丢掉它、其余照存。
      // 丢掉的东西必须说出来——否则用户以为自己设的还在，实际悄悄少了一个。
      const [droppedTools, setDroppedTools] = useState([])
      const savedTimer = useRef(null)
      const flashSaved = () => {
        setAutoNote(`已保存 ${new Date().toTimeString().slice(0, 8)}`)
        // 开关、日记这几项是单独提交的：它们存上了，不等于框里那个越界的数也存上了。
        // 越界的数还在，失败框就接着说它（自动保存那边 cfgSig 没变，不会再查一次）。
        const bad = badNumber()
        if (bad) failRange(bad)
        else {
          const badWin = badWindow()
          if (badWin) failSave(badWin)
          else setSaveFail('')
        }
        clearTimeout(savedTimer.current)
        savedTimer.current = setTimeout(() => setAutoNote(''), 2500)
      }
      // 首屏载入完先把基线记下来，否则一打开页面就会把刚读到的配置又写回去一遍。
      const baselinePending = useRef(true)
      const lastSaved = useRef('')
      // 日记三项单独提交（2026-10-28 用户反馈「开了『让我看日记』插件又自己关」）：
      // 记下最后一次动过它们的时刻，用来挡住紧接着的 load() 把旧值写回输入框。
      const diaryTouchedAt = useRef(0)
      // 还没回包的日记 patch 数量：有在飞的就不让 load() 覆盖输入框。
      const diaryPending = useRef(0)
      // 原理页两张图：点开看原图，滚轮缩放、按住拖动（2026-10-25 用户：插件里看不清）。
      const [zoom, setZoom] = useState(null)
      const dragRef = useRef(null)
      // 拖完松手后浏览器还会补一个 click；用这个标记消费那一次，别让灯箱在拖完就关。
      const zoomSuppressClick = useRef(false)
      // 2026-10-25：单轮回复字数预算（0 = 不限，默认就不提任何长度要求）
      const [replyChars, setReplyChars] = useState(0)
      // 「纠正鱼八股」（1.0，用户 m04784）：默认关。开了之后私聊时她尽量把话挂到具体一句上。
      // 放在 tab 之后声明，免得把 tab 的 hook 下标再挪一次（client.test 里写死了下标）。
      const [anchorOn, setAnchorOn] = useState(false)
      // B 站登录提示卡：他点过「不用了」就别再出现（存进 config.ui）
      const [uiHintDismissed, setUiHintDismissed] = useState(false)
      // 检查更新（2026-10-25 用户要求）：null=还没查过，{...}=查过。
      // 只有点按钮才查，不自动轮询——她运行期不该操心自己是几号版本。
      const [upd, setUpd] = useState(null)
      const [updBusy, setUpdBusy] = useState(false)
      // 自带升级（2026-10-29 用户 m00203）：null=没在升，{phase,bytes,total,error,...}=在升。
      // 下载和安装都必须是你点过确认才发生，所以这里没有"自动开始"的路径。
      const [dl, setDl] = useState(null)
      // 日记翻页（2026-10-26 用户 m01201）：一天一页、日期多于一天才出翻页按钮。
      // 正文按天取（`/diary?day=…`），翻过的缓存进 ref，来回翻不重复请求。
      const [diaryDay, setDiaryDay] = useState(0)
      const diaryCache = useRef({})
      const diaryLoaded = useRef(false)
      const [diaryTick, setDiaryTick] = useState(0)
      // 当前这天的正文没缓存就去取一次（一页一天，不预取；翻回去靠缓存）。
      const diaryDates = diary?.dates ?? []
      const diaryIdx = Math.min(Math.max(diaryDay, 0), Math.max(diaryDates.length - 1, 0))
      const diaryCur = diaryDates[diaryIdx] ?? null
      useEffect(() => {
        if (!diaryCur || diaryCache.current[diaryCur] !== undefined) return undefined
        let dead = false
        const cache = diaryCache.current
        jget(`/diary?day=${diaryCur}`)
          .then((r) => {
            if (dead || cache !== diaryCache.current) return
            cache[diaryCur] = r?.text ?? ''
            setDiaryTick((n) => n + 1)
          })
          .catch((err) => {
            if (dead || cache !== diaryCache.current) return
            // 2026-12-18（审计 3F G23-05）：失败也要留下可重试的条目，不能一直「读取中…」。
            cache[diaryCur] = { error: String(err?.message || '读取失败') }
            setDiaryTick((n) => n + 1)
          })
        return () => { dead = true }
      }, [diaryCur, diary, diaryTick])
      useEffect(() => {
        if (!zoom) return undefined
        const onKey = (e) => { if (e.key === 'Escape') setZoom(null) }
        // 2026-12-18（审计 3F G24-13）：React 的 onWheel 是被动监听，preventDefault 会被忽略，
        // 滚轮缩放时整页跟着滚。这里给放大层补一个原生非被动监听。
        const overlay = document.querySelector?.('[data-zoom-overlay]')
        const onWheel = (e) => {
          e.preventDefault()
          setZoom((z) => (z ? { ...z, scale: Math.min(4, Math.max(1, z.scale * (e.deltaY < 0 ? 1.12 : 1 / 1.12))) } : z))
        }
        window.addEventListener('keydown', onKey)
        if (overlay) overlay.addEventListener('wheel', onWheel, { passive: false })
        return () => {
          window.removeEventListener('keydown', onKey)
          if (overlay) overlay.removeEventListener('wheel', onWheel)
        }
      }, [zoom])

      // 扫码登录的轮询与倒计时（2026-11-01）。
      // 只在这张码还"活着"的时候转：waiting / scanned。走到 confirmed 就停手——
      // 后面要不要写盘由人决定，不该有东西在后台一直问。
      useEffect(() => {
        if (!qr || (qr.state !== 'waiting' && qr.state !== 'scanned')) return undefined
        const key = qr.key
        const tick = async () => {
          try {
            const r = await jget(`/bili/qr/status?key=${encodeURIComponent(key)}`)
            if (!r?.state) return
            setQr((prev) => {
              if (!prev || prev.key !== key) return prev
              const next = r.state === 'confirmed' ? 'confirmed' : r.state
              if (next === prev.state && !r.why && !r.note) return prev
              return {
                ...prev,
                state: next,
                note: String(r.why || r.note || ''),
                account: r.account ?? prev.account,
                canWrite: r.canWrite ?? prev.canWrite,
              }
            })
          } catch { /* 一次轮询失败不算数，下一次接着问 */ }
        }
        const id = setInterval(tick, 1_500)
        return () => clearInterval(id)
      }, [qr?.key, qr?.state])

      // 倒计时：只在浮层开着时走，纯本地算，不打扰宿主。
      useEffect(() => {
        if (!qr || !qr.expiresAt) return undefined
        const left = () => Math.max(0, Math.round((qr.expiresAt - Date.now()) / 1000))
        setQrLeft(left())
        const id = setInterval(() => setQrLeft(left()), 1_000)
        return () => clearInterval(id)
      }, [qr?.key, qr?.expiresAt])

      // 出门（用户 m07453）与请神（2026-10-28）两页的 state。
      // 必须写在这里：下面「读不到状态」会提前 return，return 之后再调 hook，
      // 第一次读 /state 失败时第二次渲染就少了这十几个 hook，React 直接抛错，
      // 整节连「读不到状态。」都显示不出来（issue #69）。
      const [outing, setOuting] = useState(null)
      const [outingBusy, setOutingBusy] = useState(false)
      const [outingMsg, setOutingMsg] = useState('')
      const [outingPick, setOutingPick] = useState('')
      const [outingEndAsk, setOutingEndAsk] = useState(false)
      // 回家卡上被取消勾选的条目 id（默认全勾 = 空数组）
      const [outingDrop, setOutingDrop] = useState([])
      // 复用同一趟（0.6.16，用户 m01613）：接着这个工作区上次那条会话。
      const [outingReuse, setOutingReuse] = useState(false)
      const [possess, setPossess] = useState(null)
      const [possessBusy, setPossessBusy] = useState(false)
      const [possessMsg, setPossessMsg] = useState('')
      const [possessPick, setPossessPick] = useState('')
      // 回家审查（m02241 第⑤条）：结束请神前先把这趟多出来的条目摆出来。
      // 默认全收下；取消勾选的会写成 possess-reject: 标记，之后派生时跳过。
      const [possessEndAsk, setPossessEndAsk] = useState(false)
      const [possessDrop, setPossessDrop] = useState([])

      // /config 灌进界面一次就加一。自动保存靠它在「盘上的值刚灌进来」那一帧重记基线：
      // /state 先回来、/config 后到，只在 /state 那一帧记基线的话，/config 一到界面就和基线不同，
      // 什么都没动也会整表回写一遍（issue #69）。值没变时 cfgSig 不变、effect 不跑，所以要单独一个数。
      const [cfgLoads, setCfgLoads] = useState(0)
      // cfgLoads 还是 0（/config 一次都没灌进来：打开页面时 /beliefs、/diary、/config、/browse
      // 有一个失败，Promise.all 整个拒掉）时，界面上除了 /state 带的那几项都还是初值，
      // 整表写下去会把盘上的 atOwner 写回 true、屏蔽词和工具白名单清空。这时不整表保存，用这句说清楚。
      const CFG_MISSING = '设置还没从盘上读全，这次不整表保存，免得拿界面上的初值盖掉盘上的设置。重新打开这一页再改。'
      // 「导出这一轮她读到的」（2026-11-13，用户 m04163）。放在最后声明：client.test
      // 里按 hook 下标找东西，新钩子只许往后加，不许插在中间。
      const [exportBusy, setExportBusy] = useState(false)
      const [exportNote, setExportNote] = useState('')
      // 她的东西（1.0.4）：她自己愿意留下的那些，只读、点开看正文。
      // 同样放在最后声明——上面那几条注释说的 hook 下标不能动。
      const [works, setWorks] = useState(null)
      const [workOpen, setWorkOpen] = useState(null)
      const [workMsg, setWorkMsg] = useState('')
      // 「这事已经过去了」的二次确认（2026-11-20 用户 m00849）：只存那一张卡的 id。
      // 点第一下只把确认框摆出来，按了「确定」才记账——这一笔写了撤不回来，
      // 所以要先把它的作用念清楚。同样放在最后声明：hook 下标不能往前挪。
      const [askDoneAsk, setAskDoneAsk] = useState('')
      // 2026-12-18（审计 3F G24-09/G24-10）：补答/记账防重入，自检失败要留下提示。
      // 放在 askDoneAsk 之后，不挪前面测试按固定下标取的 state（tab 仍是下标 47）。
      const [askBusy, setAskBusy] = useState('')
      const [checkErr, setCheckErr] = useState('')
      // 字幕一次读多少（2026-11-21，用户 m01746 / issue #155）：'page' | 'whole'。
      // 只能加在 hook 列表末尾：test/client.test.mjs 按下标找 hook，往前挪会把别人错位。
      const [subRead, setSubRead] = useState('page')
      // 日期 UI 的三处收尾（2026-11-24，用户 m02329）：请求序号、筛选提示、取数中的忙态。
      // 同样只加在末尾，hook 下标不能往前挪。
      const reportSeq = useRef(0)
      const [reportHint, setReportHint] = useState('')
      const histSeq = useRef(0)
      const histQRef = useRef('')
      const histQTimer = useRef(null)
      const [histBusy, setHistBusy] = useState(false)
      const [histHint, setHistHint] = useState('')
      const tabRef = useRef(tab)
      tabRef.current = tab
      const tabLoads = useRef({})
      // 2026-12-04（issue #184）：判断漂移那三个体检值已经从 /state 拆到 /quality，只跟着
      // 「状态」页签取。它不并进 state——state 的身份要留给自动保存那个 effect 比依赖。
      const [quality, setQuality] = useState(null)
      const [archiveOn, setArchiveOn] = useState(false) // 对话原文档案（2026-12-07，m07142）；放在最后，下标不能挪
      const [archiveGroupOn, setArchiveGroupOn] = useState(false)
      const [archiveHearEveryAdjusted, setArchiveHearEveryAdjusted] = useState(false) // 首次开档案问过一次，问过不再弹
      const [archivePanel, setArchivePanel] = useState({ usage: null, candidates: null, busy: false, msg: '', job: null, selected: {}, scene: 'auto', dateFrom: '', dateTo: '', calMonth: '', rangeAnchor: '', calOpen: false, oldAsDesk: false, roomsOpen: false, roomTable: null, roomRows: null, roomQ: '', roomBusy: false, roomMsg: '', roomDrill: null, roomCounts: {}, roomHit: '', roomDrafts: {}, clearArmed: false, clearBusy: false, clearMsg: '' })
      // 读一次「看过的视频」（issue #69）。回来时天数已经换了（在路上时用户又选了别的）就丢掉，
      // 别盖住新选的列表；当前这个天数没读到、列表里也不是这个天数的，就记下原因。
      // 2026-11-24（用户 m02329）：搜索走后端，词也一起存；两件事都可能变，所以按序号判先后。
      const readHist = async (days, q = '') => {
        const seq = (histSeq.current += 1)
        const word = String(q || '').trim()
        setHistBusy(true)
        try {
          const r = await jget(`/history?days=${days}${word ? `&q=${encodeURIComponent(word)}` : ''}`)
          if (seq !== histSeq.current) return
          histShown.current = { days, word }
          setHist(r)
          setHistErr('')
        } catch (e) {
          if (seq !== histSeq.current) return
          const shown = histShown.current
          setHistErr(shown?.days === days && shown.word === word ? '' : e.message)
        } finally {
          if (seq === histSeq.current) setHistBusy(false)
        }
      }

      // 打字不用每一下都发请求：停手 300ms 再搜（用户 m02329）。
      const searchHist = (word) => {
        // 输入发生时旧请求就过期，不能等到下一次真正发出查询才作废。
        histSeq.current += 1
        histQRef.current = String(word || '')
        setHistBusy(true)
        if (histQTimer.current) clearTimeout(histQTimer.current)
        histQTimer.current = setTimeout(() => {
          histQTimer.current = null
          void readHist(histDaysRef.current, histQRef.current)
        }, 300)
      }

      const loadTab = useCallback((id, force = false) => {
        const cached = tabLoads.current[id]
        if (cached?.pending) return cached.pending
        if (!force && cached && Date.now() - cached.at < 30_000) return Promise.resolve()
        const entry = { at: 0, pending: null }
        tabLoads.current[id] = entry
        const current = () => tabLoads.current[id] === entry
        let failed = false
        const get = (path, apply) => jget(path).then((r) => current() ? apply(r) : undefined).catch(() => { failed = true })
        const tasks = []
        if (id === 'now') {
          tasks.push(get('/rules', setRules), get('/away', setAway))
          // 2026-12-04（issue #184）：这三个体检值只有「状态」页签里那一块看得见，
          // 服务端已经从 /state 拆到 /quality——页签一打开才取，不跟着首屏一起等。
          // 稳定那一项是后台算的，首轮多半只回「正在量」；拆出来之后没人替它重取，不补这一下
          // 就得重新点一次页签才看得到数（以前挂在首屏，翻到这一页时后台早算完了）。
          // 隔两秒再取，最多三轮；页签换走或重读盘之后登记表一换，旧的回包自己作废。
          const readQuality = (tries = 0) => jget('/quality').then((r) => {
            if (!current()) return
            setQuality(r)
            if (r?.stability?.pending && tries < 3) {
              window.setTimeout(() => { if (current()) void readQuality(tries + 1) }, 2000)
            }
          }).catch(() => { failed = true })
          tasks.push(readQuality())
        }
        if (id === 'home') {
          tasks.push(get('/beliefs', setBeliefs), get('/home', setHome),
            get('/inbox?limit=60', setInbox), get('/works?limit=30', setWorks),
            get('/ask', setAsks), get('/dream', setDreams), get('/diary', (d) => {
              setDiary(d)
              for (const it of d?.items ?? []) diaryCache.current[it.date] = it.text
              if (!diaryLoaded.current) { setDiaryDay(0); diaryLoaded.current = true }
            }))
        }
        if (id === 'bili') {
          tasks.push(get('/browse', setBrowse), get('/risk', setRisk), get('/away', setAway),
            get('/comment', setCm), get('/at', setAtStatus), Promise.resolve(setBiliState({state:'none',note:'XM 未启用登录。'})),
            get('/owner', (o) => { setOw(o); setOwMid(String(o?.mid ?? '')); setOwName(String(o?.name ?? '')) }),
            readHist(histDaysRef.current, histQRef.current))
        }
        if (id === 'memory') {
          // 2026-12-18（审计 3F G23-04）：占用数据也走当前页签的作废守卫（旧回包不灌回上一局）；
          // 它只是补充信息，失败不把整页签标成失败——否则每次重访记忆页都会被强制重取一遍。
          tasks.push(get('/memory', setMem), jget('/archive/usage')
            .then((u) => { if (current()) setArchivePanel((p) => ({ ...p, usage: u })) })
            .catch(() => {}))
        }
        if (id === 'outing') tasks.push(get('/outing', setOuting), get('/possession', setPossess))
        if (id === 'data') {
          tasks.push(get('/paths', setDataPaths), get('/backup/auto', setAutoState), get('/cloud', setCloudState),
            get('/reset', (i) => { setResetInfo(i); setResetPending(i?.pending ?? null) }),
            get('/log?lines=40', setLogTail), get('/decisions?days=7', setDecisions),
            get('/reports', async (r) => {
              setReports(r)
              if (r.dates?.length) {
                const latest = await jget(`/reports?date=${r.dates[0]}`)
                if (current()) setReports(latest)
              }
            }), get('/move', (mv) => {
              setMoveInfo(mv)
              if (mv?.sizing) window.setTimeout(() => { if (current()) void get('/move', setMoveInfo) }, 4000)
            }))
        }
        if (id === 'env' || id === 'grow') {
          const markToolsFail = () => { if (current()) setToolsLoad((v) => (v === 'ok' ? v : 'fail')) }
          tasks.push(jget('/tools').then((r) => {
            if (!current()) return
            if (!r) { failed = true; return markToolsFail() }
            setToolsKnown(Array.isArray(r.known) ? r.known : null)
            setToolsOwnLayer(Array.isArray(r.ownLayer) ? r.ownLayer : [])
            setToolsHerTools(Array.isArray(r.herTools) ? r.herTools : [])
            setToolsHerScene(Array.isArray(r.herSceneTools) ? r.herSceneTools : [])
            setToolsBlocked(Array.isArray(r.blocked) ? r.blocked : [])
            setToolsAllowNow(Array.isArray(r.allowNow) ? r.allowNow : null)
            setToolsEffective(Array.isArray(r.effective) ? r.effective : null)
            setToolsRunKnown(Object.prototype.hasOwnProperty.call(r, 'allowNow'))
            setToolsSkippedSure(typeof r.skippedSure === 'boolean' ? r.skippedSure : null)
            setToolsLoad('ok')
          }).catch(() => { failed = true; markToolsFail() }))
        }
        entry.pending = Promise.all(tasks).then(() => {
          if (!failed) entry.at = Date.now()
        }).finally(() => { entry.pending = null })
        return entry.pending
      }, [])

      const load = useCallback(async (clearData = false) => {
        setErr('')
        // 重新读盘之后要重新记基线（撤销 / 刷新都走这里）。
        baselinePending.current = true
        // 换掉请求登记表，旧请求晚到时不能重新灌回重读前的数据。
        tabLoads.current = {}
        const generation = tabLoads.current
        const current = () => tabLoads.current === generation
        histSeq.current += 1
        reportSeq.current += 1
        if (clearData) {
          diaryCache.current = {}
          diaryLoaded.current = false
          histShown.current = null
          setHist({ groups: [], total: 0 })
          setHistErr('')
          setHistBusy(false)
          setBeliefs(null); setDiary(null); setHome(null); setInbox(null)
          setWorks(null); setWorkOpen(null); setAsks(null); setDreams(null)
          setBrowse(null); setMem(null); setOuting(null); setPossess(null)
          setQuality(null)
          setReports({ dates: [], date: null, md: '' })
        }
        void loadTab(tabRef.current, true)
        jget('/state').then((r) => { if (current()) setState(r) }).catch((e) => { if (current()) setErr(String(e?.message || e)) })
        jget('/notices').then((r) => { if (current()) setNotices(Array.isArray(r?.list) ? r.list : []) }).catch(() => {})
        jget('/unclaimed').then((u) => { if (current()) setUnclaimed(Array.isArray(u?.list) ? u.list : []) }).catch(() => {})
        jget('/avatar/info').then((r) => {
          if (!current()) return
          setAvatarPresent(Boolean(r?.present))
          setAvatarBytes(Number(r?.bytes) || 0)
        }).catch(() => {})
        try {
          // 整份配置独立应用；状态和页签读不到也不阻止它，读不全仍禁止整表保存。
          const c = await jget('/config')
          if (!current()) return
          const cfgOk = Boolean(c && c.config && typeof c.config === 'object' && !Array.isArray(c.config))
          if (!cfgOk) { failSave(CFG_MISSING); return }
          const cfg = c.config
          // 刚点过日记开关就别用服务端的旧值把它压回去（下面的 patchDiary 已经存过盘了）
          if (!diaryPending.current && Date.now() - diaryTouchedAt.current > 3000) {
            // 服务端没给这个字段（undefined）不等于 false，别把空值当成「关掉」写回界面
            const dv = cfg.diary?.visible
            const de = cfg.diary?.enabled
            if (typeof dv === 'boolean') setDiaryVisible(dv)
            if (typeof de === 'boolean') setDiaryEnabled(de)
          }
          // 主动说话（.dev 专属）：没这个字段就是没开过，保持默认关闭。
          const pr = cfg.proactive
          if (pr && typeof pr === 'object') {
            setProactiveOn(pr.enabled === true)
            setProactiveMax(Number(pr.maxPerDay ?? 2))
            {
              // 新键按分钟；老配置只有 minIdleHours（小时），读的时候换算一次。
              const legacyHours = Number(pr.minIdleHours)
              const minutes = Number(pr.quietMinutes ?? (Number.isFinite(legacyHours) ? legacyHours * 60 : 360))
              setProactiveIdle(Number.isFinite(minutes) ? minutes : 360)
              proactiveIdleSaved.current = Number.isFinite(minutes) ? minutes : 360
            }
            setProactiveTools(Array.isArray(pr.sendTools) ? pr.sendTools.join(', ') : '')
            setProactiveCompact(pr.foldSilent !== false)
            setProactiveSeen(pr.idleCountsSeen !== false)
            setDoingOn(pr.allowDoing === true)
            setInterestGateOn(pr.interestGate === true)
            setDoingPerDay(Number(pr.consumePerDay ?? 1))
            setDoingPerWeek(Number(pr.consumePerWeek ?? 3))
            setWorksVersionsPerDay(Number(cfg.works?.versionsPerDay ?? 2))
            setWorksKeepVersions(cfg.works?.keepVersions !== false)
            setDoingClasses(Object.entries(pr.toolClasses && typeof pr.toolClasses === 'object' ? pr.toolClasses : {})
              .map(([k, v]) => `${k}=${v}`).join('\n'))
          }
          // 2026-11-28：/config 回的是 `{config, file}`。要是空体、坏 JSON 或是别的形状，
          // `c.config` 就不在——这时候界面只能停在初值上。这种情况**不许当成「读全了」**：
          // 不计数、把原因摆在设置页上（CFG_MISSING），自动保存也会被它挡住，
          // 免得拿界面上的初值去盖掉盘上的设置（用户看到的就是「设置全变回默认」）。
          setAbsent(Number(cfg.absenceAfterDays ?? 2))
          setWakes(Number(cfg.wakesPerDay ?? 1))
          setQuietMin(Number(cfg.daily?.quietMin ?? 10))
          setEventsPerDay(Number(cfg.daily?.events ?? 1))
          setQuestionsPerDay(Number(cfg.daily?.questions ?? 1))
          setAvoidText(((cfg.avoid?.keywords) || []).join('，'))
          // 拆成两颗开关，各读各的闸门。
          // bili.enabled 管「她自己能不能出门看」；browse.enabled 管「家里会不会按时间替她逛」。
          // 以前合成一颗，关掉之后她照样能翻（甚至能看画面），用户看到的就是一颗假开关。
          setBiliOn(cfg.bili?.enabled !== false)
          setSubOn(cfg.bili?.sub !== false)
          // 一次读多少：老配置里没有这一项 = 'page'（最省的那档）。
          setSubRead(cfg.bili?.read === 'whole' ? 'whole' : 'page')
          setBrowseOn(cfg.browse?.enabled !== false)
          setBrowsePerDay(Number(cfg.browse?.perDay ?? 1))
          setBrowsePendingDays(Number(cfg.browse?.pendingDays ?? 7) || 7)
          setBrowseTopN(Number(cfg.browse?.topN ?? 4))
          setBrowseDanmaku(Number(cfg.browse?.danmaku ?? 6))
          setBiliMinGap(Number(cfg.bili?.minIntervalMs ?? 800))
          setBiliJitter(Number(cfg.bili?.jitterMs ?? 500))
          setDriveOn(cfg.drive?.enabled !== false)
          setInterestOn(cfg.interest?.enabled !== false)
          setDreamEnabled(cfg.dream?.enabled !== false)
          // 旧配置里 cue 可能只有总开关，甚至没有这一段；三路新开关默认是开的。
          // 直接塞 cfg.cue 会让界面把缺席的键读成关（2026-12-14，PR #244 回归）。
          setCue({ enabled: true, judge: true, flash: true, material: true, withExternalMemory: false, ...(cfg.cue ?? {}) })
          setSelfWakeOn(cfg.memory?.selfWake !== false)
          setEchoOn(cfg.memory?.echo !== false)
          setSoulOn(cfg.soul?.enabled === true)
          setMoodOn(cfg.mood?.enabled === true)
          setSceneOn(cfg.scene?.enabled === true)
          setArchiveOn(cfg.archive?.enabled === true)
          setArchiveGroupOn(cfg.archive?.includeGroup === true)
          setArchiveHearEveryAdjusted(cfg.archive?.hearEveryAdjusted === true); setArchivePanel((p) => ({ ...p, oldAsDesk: cfg.archive?.oldImportAsDesk === true, backfillAuto: cfg.archive?.backfillCurrent === true }))
          setNotifyOn(cfg.notify?.enabled === true)
          setCommentOn(cfg.comment?.enabled === true)
          setCommentPerDay(Number(cfg.comment?.perDay ?? 1))
          setCommentReplyPerDay(Number(cfg.comment?.replyPerDay ?? 2))
          setCommentReplyTo(cfg.comment?.replyToReplies !== false)
          // 「评论开头 @ 你」也随整表提交，就得和别的项一样从 /config 读（issue #69）。
          // 以前只在下面 /owner 成功时才设，/owner 一失败，界面停在初值 true，
          // 下一次自动保存就把盘上关着的它写回 true。判据和 GET /owner 同一个。
          setAtOwner(cfg.comment?.atOwner !== false)
          setCommentScanMin(Number(cfg.comment?.scanEveryMin ?? 30))
          const bp = Number(cfg.bridge?.port ?? 0)
          setBridgePort(bp)
          bridgePortSaved.current = bp
          setBridgeUrlLive(typeof c.bridge === 'string' ? c.bridge : '')
          setBridgeDirsText((Array.isArray(cfg.bridge?.dirs) ? cfg.bridge.dirs.map(String) : []).join('\n'))
          // 群聊场景隐私保护（2026-12-04，用户 m01166）：三态照搬，别把「没配过」压成「关」——
          // 压平之后界面会显示成他关过，其实系统还该替他自动打开。
          const pv = /** @type {any} */ (cfg.privacy)
          setPrivShared(pv && typeof pv === 'object'
            ? (pv.sharedSession === true ? true : pv.sharedSession === false ? false : null)
            : null)
          setPrivOnlyGroup(pv?.hideOnlyInGroup === true)
          if (typeof c.privacyAuto === 'boolean') setPrivAuto(c.privacyAuto)
          setAtOn(cfg.at?.enabled === true)
          setAtEveryMin(Number(cfg.at?.scanEveryMin ?? 5))
          setAtPerDay(Number(cfg.at?.perDayMax ?? 20))
          setAtOthers(cfg.at?.others !== false)
          setAtOwnerWake(cfg.at?.ownerWake !== false)
          setRotateAfter(Number(cfg.chat?.rotateAfter ?? 120))
          setCarryTurns(Number(cfg.chat?.carry ?? 3))
          setReplyChars(Number(cfg.chat?.replyChars ?? 0))
          setAnchorOn(cfg.chat?.anchor === true)
          setUiHintDismissed(cfg.ui?.ownerHintDismissed === true)
          setToolsAllowText((cfg.tools?.allow ?? []).join(', '))
          // 「什么时候想起它」（2026-12-05，issue #208）：一行一条 `名字=一句话`。
          // 只写处境的草稿，跟白名单一样按「保存设置」一起提交。
          setToolsHintsText(
            Object.entries(cfg.tools?.hints ?? {})
              .map(([k, v]) => `${k}=${v}`)
              .join('\n'),
          )
          setToolsAllowSaved(Array.isArray(cfg.tools?.allow) ? cfg.tools.allow.map(String) : [])
          setToolsRestrict(cfg.tools?.restrict !== false)
          setDocBudget(Number(cfg.memory?.docBudget ?? 3800))
          setBeliefsShown(Number(cfg.memory?.beliefsShown ?? 3))
          setHearEvery(Number(cfg.memory?.hearEvery ?? 3))
          setGrowthDaysUi(Number(cfg.growthDays ?? 30))
          setDiaryKeep(Number(cfg.diary?.keepDays ?? 0))
          setBrowseDeepRead(Number(cfg.browse?.deepRead ?? 6))
          setBrowseVoices(cfg.browse?.voices !== false)
          setPeopleHerWords(cfg.people?.others?.enabled === true)
          setPeopleOthersWords(cfg.people?.others?.rememberOthers === true)
          setVideoOn(cfg.video?.enabled !== false)
          setVideoPerDay(Number(cfg.video?.perDay ?? 2))
          setVideoFrames(Number(cfg.video?.frames ?? 9))
          setAvoidMinDur(Number(cfg.avoid?.minDuration ?? 60))
          setAvoidMids(((cfg.avoid?.upMids) || []).join('，'))
          setSleepEvery(Number(cfg.memory?.sleepEveryDays ?? 7))
          setSleepKeep(Number(cfg.memory?.sleepKeep ?? 12))
          // 自动备份（2026-11-14，用户 m00002）：三项设置 + 现在攒了几份。
          // 状态取不到就当没有（数据页照常显示设置项，只是不列文件）。
          setBackupOn(cfg.backup?.enabled !== false)
          setBackupEvery(Number(cfg.backup?.everyDays ?? 1))
          setBackupKeep(Number(cfg.backup?.keep ?? 2))
          const scope = {
            coreOnly: cfg.backup?.coreOnly === true,
            extras: Array.isArray(cfg.backup?.extras) ? cfg.backup.extras : [],
          }
          backupScopeRef.current = scope
          setBackupScope(scope)
          setBackupSkipAttachments(cfg.backup?.skipAttachments !== false)
          setBackupSecrets(cfg.backup?.withSecrets === true)
          // 云端备份（2026-11-14，用户 m01090）：同样是单独提交，不进整表。
          setCloudOn(cfg.cloud?.enabled === true)
          setCloudEvery(Number(cfg.cloud?.everyDays ?? 1))
          setCloudKeep(Number(cfg.cloud?.keep ?? 3))
          setCloudEncrypt(cfg.cloud?.encrypt !== false)
          setCloudLatestUp(cfg.cloud?.latestUp === true)
          // 时段：醒来 / 上网 / 说话。坏值由服务端兜底，这里只做展示。
          const w0 = Array.isArray(cfg.window) ? cfg.window : ['20:00', '23:00']
          // 多段（2026-11-30）：`windows` 是全量，老配置只有 `window` 时按一段处理。
          const ws = Array.isArray(cfg.windows) && cfg.windows.length
            ? cfg.windows.filter((x) => Array.isArray(x) && x.length === 2).map((x) => [String(x[0]), String(x[1])])
            : []
          setWakeSegs(ws.length ? ws : [[String(w0[0]), String(w0[1])]])
          // 上网时段：没单独配（null）就是跟着醒来时段，界面上直接显示醒来那两个数。
          const b0 = Array.isArray(cfg.browse?.window) ? cfg.browse.window : w0
          setBrowseFrom(b0[0]); setBrowseTo(b0[1])
          const c0 = Array.isArray(cfg.comment?.window) ? cfg.comment.window : ['20:00', '23:00']
          setCommentFrom(c0[0]); setCommentTo(c0[1])
          // 盘上的值刚灌进界面：这一帧重记基线，不当成「改过了」再写回去（见 cfgLoads）。
          // 只有真读到了整份配置才算读全；否则基线不动、发送照样被 CFG_MISSING 挡着。
          if (cfgOk) {
            baselinePending.current = true
            setCfgLoads((n) => n + 1)
            // 读全了：之前那句「还没从盘上读全」不再成立，收起来（别的失败原因照留）
            setSaveFail((m) => (m === CFG_MISSING ? '' : m))
          }
        } catch (e) {
          if (current()) setErr(e.message)
        }
      }, [])

      useEffect(() => {
        load()
        return () => {
          histSeq.current += 1
          if (histQTimer.current) clearTimeout(histQTimer.current)
        }
      }, [load])

      useEffect(() => {
        void loadTab(tab, tab === 'home')
      }, [tab, loadTab])

      // 查询范围变更后立即刷新列表，并持久化选择。
      const pickHistDays = useCallback(async (v) => {
        const n = Number(v)
        const days = HIST_DAYS_OPTIONS.includes(n) ? n : 14
        histDaysRef.current = days
        setHistDays(days)
        setHistPage(0)
        setHistErr('')
        // 换了查询范围，原来挑的那一天多半已经不在这段记录里了：一起清掉，
        // 不然会停在「对上的 0 条」上，还以为是搜坏了（2026-11-24，用户 m02329 的第 1 条）。
        setHistPick('')
        setHistOpen(false)
        setHistHint('')
        if (histQTimer.current) { clearTimeout(histQTimer.current); histQTimer.current = null }
        storeHistDays(days)
        // 先选 90 再选 7，90 那次晚到时下拉框是 7、列表却是 90 天的：readHist 对不上就丢掉（issue #69）。
        // 只读卡片，失败不打断别处，只在这张卡里说没读到。
        await readHist(days, histQRef.current)
      }, [])

      // 在线状态每 30 秒刷一次；页面在后台就不轮询（省电，也不制造无谓请求）。
      // 2026-10-23 加：他要能看见「醒了但没做什么」这种状态，而不是只有结果。
      useEffect(() => {
        let stop = false
        const peek = async () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          try { const r = await jget('/status'); if (!stop) setSt(r) }
          catch { if (!stop) setSt({ phase: 'offline', label: '离线', detail: '服务没开，或者插件没加载' }) }
        }
        peek()
        const t = setInterval(peek, 30_000)
        return () => { stop = true; clearInterval(t) }
      }, [])

      // ---- 说话提醒（P3-3 重写，2026-10-23）----
      // 服务端只回答"该不该提醒、提醒什么"（GET /notify 的 due/text），
      // **弹是这里的事**。原实现调隐藏 PowerShell 弹 WinRT Toast，被火绒当
      // 木马行为拦下；更糟的是静默拦截时没有任何错误返回，lastShown 照样
      // 被写掉 → 当天再也不会弹。现在只用浏览器自己的能力，不产生任何子进程。
      //
      // 页面关着就不会有提醒——这是他本人接受的取舍（m05389）：第二天打开
      // 观测台照样能看到她说过什么。
      useEffect(() => {
        const has = typeof window !== 'undefined' && 'Notification' in window
        setNotifyPerm(has ? window.Notification.permission : 'unsupported')
        let stop = false
        const poll = async () => {
          try {
            const r = await jget('/notify')
            if (stop || !r?.due || !r?.text) return
            let shown = false
            if (has && window.Notification.permission === 'granted') {
              try {
                new window.Notification('大肥鱼跟你说话', { body: r.text, tag: 'dsh-fish' })
                shown = true
              } catch { /* 系统禁了就退到气泡 */ }
            }
            // 弹不出来也要让他看见——不然这条提醒就白记了
            if (!shown) setBubble(r.text)
            await jpost('/notify', { shown: true })
          } catch { /* 轮询失败不打扰他 */ }
        }
        poll()
        const t = setInterval(poll, 60_000)
        return () => { stop = true; clearInterval(t) }
      }, [])

      const allowNotify = async () => {
        try {
          if (typeof window === 'undefined' || !('Notification' in window)) {
            setErr('这个浏览器不支持桌面通知，大肥鱼说话时我只能在页面里提示你。')
            return
          }
          const p = await window.Notification.requestPermission()
          setNotifyPerm(p)
          setNote(p === 'granted'
            ? '好了，大肥鱼说话时会在系统里提醒你（一天最多一次）。'
            : '没拿到通知权限——那就在页面顶上提示你，效果一样的。')
        } catch (e) { setErr(e.message) }
      }


      // 只提交"环境"字段。她的性格相关的键一个都不在这里（B §8）。
      // 手动按钮和自动保存在同一处组装，避免两份字段表漂移。
      const buildConfig = () => ({
        absenceAfterDays: Number(absent),
        wakesPerDay: Number(wakes),
        daily: { events: Number(eventsPerDay), questions: Number(questionsPerDay), quietMin: Number(quietMin) },
        growthDays: Number(growthDaysUi),
        // diary 不在这张表里：它有自己的 patchDiary（见下）。
        // 整表提交会把日记三项一起写一遍，手里一旦是旧值就等于替用户把开关关掉。
        avoid: {
          keywords: avoidText.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean),
          minDuration: Number(avoidMinDur),
          upMids: avoidMids.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean),
        },
        // 醒来时段：`window` 是第一段（老字段），`windows` 是全量（2026-11-30）。
        window: wakeSegs[0] ? wakeSegs[0].slice() : ['20:00', '23:00'],
        windows: wakeSegs.map((s) => s.slice()),
        // 2026-11-07（用户反馈）：能上网这颗开关要写到两个地方——
        // bili.enabled 是 0.9.x 下 bili_look / bili_watch 真正认的闸门；
        // browse.enabled 留着给老参数（以及以后要不要恢复自动刷的那个决定）。
        browse: { enabled: browseOn, perDay: Number(browsePerDay), pendingDays: Number(browsePendingDays), topN: Number(browseTopN), deepRead: Number(browseDeepRead), danmaku: Number(browseDanmaku), voices: Boolean(browseVoices), window: [browseFrom, browseTo] },
        video: { enabled: videoOn, perDay: Number(videoPerDay), frames: Number(videoFrames) },
        bili: { enabled: biliOn, sub: Boolean(subOn), read: String(subRead || 'page'), minIntervalMs: Number(biliMinGap), jitterMs: Number(biliJitter) },
        notify: { enabled: notifyOn },
        chat: { rotateAfter: Number(rotateAfter), replyChars: Number(replyChars), carry: Number(carryTurns), anchor: Boolean(anchorOn) },
        // 「什么时候想起它」（2026-12-05，issue #208）：一行一条 `名字=一句话`。
        // 只写处境——参数仍旧由工具自己的说明讲，这里复述一遍她会在两份说法之间挑错。
        tools: {
          restrict: Boolean(toolsRestrict),
          allow: toolsAllowSaved,
          hints: (() => {
            const out = {}
            for (const line of String(toolsHintsText ?? '').split(/\r?\n/)) {
              const i = line.indexOf('=')
              if (i < 0) continue
              const k = line.slice(0, i).trim()
              const v = line.slice(i + 1).trim()
              if (k && v) out[k] = v
            }
            return out
          })(),
        },
        memory: { docBudget: Number(docBudget), sleepEveryDays: Number(sleepEvery), sleepKeep: Number(sleepKeep), beliefsShown: Number(beliefsShown), hearEvery: Number(hearEvery), echo: Boolean(echoOn) },
        comment: {
          enabled: commentOn,
          perDay: Number(commentPerDay),
          replyPerDay: Number(commentReplyPerDay),
          replyToReplies: commentReplyTo,
          atOwner,
          scanEveryMin: Number(commentScanMin),
          window: [commentFrom, commentTo],
        },
        at: {
          enabled: atOn,
          scanEveryMin: Number(atEveryMin),
          perDayMax: Number(atPerDay),
          others: atOthers,
          ownerWake: atOwnerWake,
        },
        // 群聊里的话（认识人 S2，2026-11-23，用户 m03903）。只提交这两颗布尔——
        // 同组的量闸（每天几条、多少字）是硬上限，不进设置页；deepMerge 不会碰它们。
        people: { others: { enabled: Boolean(peopleHerWords), rememberOthers: Boolean(peopleOthersWords) } },
        // 桥接投递口（2026-11-19，用户 m00805）。0 = 不开。
        bridge: { port: Number(bridgePort) },
      })

      // 数字框可能停在半截（清空、只打了一个「1」）。这种值不写盘，
      // 否则服务端 clamp 会静默改成下限，用户以为自己输的就是生效值。
      const NUM_BOUNDS = [
        ['冷落天数', absent, 1, 30],
        ['每天定时醒几次', wakes, 0, 12],
        ['每天几张事件卡', eventsPerDay, 0, 12],
        ['每天问题卡数', questionsPerDay, 0, 6],
        ['成长周期', growthDaysUi, 7, 180],
        // 日记三项不在这里：它们由 patchDiary 单独提交（整表保存会把开关写回旧值）。
        ['最短时长', avoidMinDur, 0, 3600],
        ['每天最多刷几次', browsePerDay, 0, 10],
        ['整理只看最近几天', browsePendingDays, 1, 60],
        ['每次翻几条', browseTopN, 1, 20],
        ['每条读几条热评', browseDeepRead, 0, 20],
        ['每条读几条弹幕', browseDanmaku, 0, 30],
        ['两次请求最少隔多久', biliMinGap, 200, 120000],
        ['随机多等', biliJitter, 0, 60000],
        ['每天看几条视频画面', videoPerDay, 0, 6],
        ['每天最多搭话', proactiveMax, 0, 12],
        ['每天最多递几条', atPerDay, 0, 100],
        ['对话停下来多久才叫醒', quietMin, 0, 60],
        ['每条取几帧', videoFrames, 4, 30],
        ['聊满多少轮换新会话', rotateAfter, 0, 500],
        ['换新会话时带几轮原话', carryTurns, 0, 20],
        [S('她一轮最多写多少字'), replyChars, 0, 2000],
        ['身份段字数', docBudget, 1800, 8000],
        ['眼前的判断条数', beliefsShown, 1, 8],
        ['回头想间隔', sleepEvery, 0, 60],
        ['总共留几条自述', sleepKeep, 0, 100],
        ['每几轮记一句', hearEvery, 0, 50],
        ['每天几条评论', commentPerDay, 0, 10],
        ['每天回复几条', commentReplyPerDay, 0, 10],
        ['隔几分钟扫', commentScanMin, 5, 720],
        ['桥接兼容端口', bridgePort, 0, 65535],
      ]
      const badNumber = () => {
        for (const [label, value, lo, hi] of NUM_BOUNDS) {
          const n = Number(value)
          if (!Number.isFinite(n) || n < lo || n > hi) return `${label}（${lo}–${hi}）`
        }
        return ''
      }
      // 时间段的错不是数字越界，别套「这个数不在允许范围里」；起止相同在输入框下面已经
      // 写了红字，这里再拦一次是为了不让它被自动保存悄悄写回默认的 20:00–23:00。
      const badWindow = () => {
        const one = (label, from, to) => {
          if (!from || !to) return `${label}：开始和结束都要填。`
          if (from === to) return `${label}：开始和结束不能是同一时刻。要全天，请设 00:00–23:59。`
          return ''
        }
        const segs = Array.isArray(wakeSegs) && wakeSegs.length ? wakeSegs : [['20:00', '23:00']]
        for (let i = 0; i < segs.length; i += 1) {
          const label = segs.length > 1 ? `${S('她醒着的时间段')}（第 ${i + 1} 段）` : S('她醒着的时间段')
          const why = one(label, segs[i][0], segs[i][1])
          if (why) return why
        }
        return one('上网时段', browseFrom, browseTo)
          || one('评论时段', commentFrom, commentTo)
      }

      // 日记三项单独提交（2026-10-28 用户反馈「开了『让我看日记』插件又自己关」）。
      // 走整表保存时，任何一项环境参数变化都会顺带把 diary 一起写一遍；
      // 只要那一刻手里是旧值，开关就被静默翻回去。这里改成「改了哪项就只提交哪项」，
      // 服务端 updateConfig 是深合并，没传的键原样保留。
      const patchDiary = async (patch) => {
        diaryTouchedAt.current = Date.now()
        diaryPending.current += 1
        try {
          await jpost('/config', { diary: patch })
          flashSaved()
        } catch (e) { failSave(e.message) } finally { diaryPending.current -= 1 }
      }

      // 主动说话（0.8.1 本机实验）：同样只提交改了的那一项，别把别的开关写回旧值。
      const patchProactive = async (patch) => {
        try {
          await jpost('/config', { proactive: patch })
          flashSaved()
          return true
        } catch (e) { failSave(e.message); return false }
      }

      // 外部工具分类（2026-11-14，用户 m01618）：一行一个 `工具名=类别`。
      // 只认这四类；写错的行直接忽略，不把半截对象写进配置。
      const parseToolClasses = (text) => {
        const out = {}
        for (const line of String(text ?? '').split(/[\n,，;；]+/)) {
          const m = /^\s*([A-Za-z0-9_.-]+)\s*[=:：]\s*(produce|consume|effect|self)\s*$/.exec(line)
          if (m) out[m[1]] = m[2]
        }
        return out
      }

      // 「安静多久才搭话」（issue #69）：2026-11-22 起按分钟填，10 分钟–24 小时。
      // 停手 700ms 再存；清空、不在范围里的不写，小数取整后再存。
      const QUIET_MINUTES = [10, 24 * 60]
      const pickProactiveIdle = (v) => {
        setProactiveIdle(v)
        clearTimeout(proactiveIdleTimer.current)
        const raw = String(v ?? '').trim()
        const n = Number(raw)
        if (!raw || !Number.isFinite(n) || n < QUIET_MINUTES[0] || n > QUIET_MINUTES[1]) return
        const minutes = Math.round(n)
        proactiveIdleTimer.current = setTimeout(async () => {
          // 框里换成要存的那个数：小数取了整，中间有过重读（load）把框改回旧值的，也对回来
          setProactiveIdle(minutes)
          if (minutes === proactiveIdleSaved.current) return
          proactiveIdleSaved.current = minutes
          const ok = await patchProactive({ quietMinutes: minutes })
          // 没存上：不知道盘上现在是几，下次不管填几都再写
          if (!ok && proactiveIdleSaved.current === minutes) proactiveIdleSaved.current = null
        }, 700)
      }

      // 顶层那三个开关（梦 / 主动性 / 兴趣）：各写各的组，互不覆盖。
      const patchGroup = async (key, patch) => {
        try {
          await jpost('/config', { [key]: patch })
          flashSaved()
        } catch (e) { failSave(e.message) }
      }

      // 改完就生效：任何一项变了，停手 700ms 就写盘（连点加减号也只写一次）。
      const cfgSig = JSON.stringify(buildConfig())
      useEffect(() => {
        if (!state) return
        const bad = badNumber()
        const badWin = badWindow()
        // 越界的数改回范围里了，失败框就收起来：改回的正好是盘上的值时，下面那句会直接返回、不再写盘，
        // 框就一直挂着说「超出了允许的范围」。别的原因的失败不在这里收。
        if (saveFailRange && !bad) failSave('')
        if (/^(她醒着的时间段|上网时段|评论时段)：/.test(saveFail) && !badWin) failSave('')
        if (baselinePending.current) { baselinePending.current = false; lastSaved.current = cfgSig; return }
        if (cfgSig === lastSaved.current) return
        // 越界是眼前的错，先说这个；「还没读全」只是拦着不写盘，别盖过它（issue #95 的用例）。
        if (bad) { failRange(bad); return }
        if (badWin) { failSave(badWin); return }
        if (!cfgLoads) { failSave(CFG_MISSING); return }
        const t = setTimeout(async () => {
          try {
            const r = await jpost('/config', buildConfig())
            lastSaved.current = cfgSig
            // 服务端丢掉了几个「这台机器上不存在」的名字（2026-10-31 issue #14）：
            //   · 把 cleaned 名单收回来，否则下一次整表提交又带着它、每次都白丢一遍；
            //   · 名字说出来，别让用户以为自己设的还在。
            //   · 只改「已存名单」，不动输入框里的草稿——他可能正在那儿打字。
            const gone = Array.isArray(r?.droppedTools) ? r.droppedTools.filter(Boolean) : []
            if (gone.length) {
              const kept = Array.isArray(r?.config?.tools?.allow) ? r.config.tools.allow.map(String) : []
              setToolsAllowSaved(kept)
              setDroppedTools(gone)
            }
            flashSaved()
          } catch (e) { failSave(e.message) }
        }, 700)
        return () => clearTimeout(t)
      }, [cfgSig, state, cfgLoads])

      const saveTools = async () => {
        setBusy('tools'); setToolsSaveNote(''); setToolsSaveErr('')
        try {
          let known = toolsKnown
          let own = toolsOwnLayer
          // 2026-10-29：每次保存都问一次宿主，顺带拿回 own 层名单。
          // 以前只在 known 为空时问，于是「哪些名字收窄挡不住」永远是空的。
          try {
            const r = await jget('/tools')
            const names = Array.isArray(r?.known) ? r.known : null
            if (names && names.length) { known = names; setToolsKnown(names) }
            own = Array.isArray(r?.ownLayer) ? r.ownLayer : []
            setToolsOwnLayer(own)
            setToolsBlocked(Array.isArray(r?.blocked) ? r.blocked : [])
            if (Array.isArray(r?.herTools)) setToolsHerTools(r.herTools)
            setToolsAllowNow(Array.isArray(r?.allowNow) ? r.allowNow : null)
            setToolsEffective(Array.isArray(r?.effective) ? r.effective : null)
            setToolsRunKnown(Boolean(r) && Object.prototype.hasOwnProperty.call(r, 'allowNow'))
            setToolsSkippedSure(typeof r?.skippedSure === 'boolean' ? r.skippedSure : null)
            setToolsLoad('ok')
          } catch { /* 拿不到就沿用旧名单，只查拼写 */ }
          const check = checkToolNames(toolsAllowText, known)
          if (!check.ok) {
            setToolsSaveErr(`这些名字不对：${check.unknown.join('、')}。没保存。`)
            return
          }
          // 名单没拿到（她还没在本进程里开过会话，或宿主换了版本）时，只查了拼写——
          // 这点必须说出来，否则用户以为「过了校验」就等于「名字一定存在」。
          const onlyShape = !known || !known.length
          const before = toolsAllowSaved.length
          // strictTools：这是用户刚在输入框里敲完点的「保存」，坏名字要当场拦下来。
          // 页面自动保存走的是另一条（不带这个标记）：那边丢掉坏名字、其余照存，
          // 因为回传的是盘上已有的旧名单，用户没在编辑它（2026-10-31 issue #14）。
          //
          // allowShrink：服务端对「白名单变少」一律 409（issue #191 第九节）——
          // 那条判据挡的是「拿一份小列表试形状就把生产名单换掉」这类误操作。
          // 这里是他亲手在框里删掉的名字、又亲手按了保存，所以由界面确认这一下：
          // **自动保存那条不带它**，那条每次整表回传，不该有资格删名字。
          const saved = await jpost('/config', { tools: { restrict: Boolean(toolsRestrict), allow: check.names }, strictTools: true, allowShrink: 'confirm' })
          // 服务端存盘后会当场换刀（0.9.8 起）：返回 toolsLive 就是换成了，没返回就是没动名单。
          const live = saved?.toolsLive?.ok === true
          const deferredTools = saved?.toolsLive?.deferred ?? 0
          setToolsAllowSaved(check.names)
          await load()
          const delta = check.names.length - before
          // 回执按收窄开没开分两支（0.9.5 只看名单是不是空的，两头都说反了）：
          // 收窄关着时白名单不限制她，多填少填都不会让她「多看见」「少看见」什么；
          // 收窄开着时名单清空，当场就只剩她自己的那几件。
          // 0.9.8（2026-11-11，外部用户反馈）：白名单存完当场换刀，不用重启；
          // 只有老服务端（没回 toolsLive）才按旧说法说「重启之后」。
          const tail = live && deferredTools
            ? `（这一局还有 ${deferredTools} 条${SELF_SHE}自己的工具没登记齐，下次开新会话会补进去。）`
            : ''
          if (!toolsRestrict) {
            setToolsSaveNote(check.names.length
              ? `存好了。收窄关着，白名单现在不限制${SELF_SHE}：${SELF_SHE}照样能用全部工具。名单一共 ${check.names.length} 个，打开收窄才按它来。`
              : S('存好了。收窄关着，白名单现在不限制她：她照样能用全部工具；打开收窄才按名单来。'))
          } else if (!check.names.length) setToolsSaveNote(live ? S('存好了，现在就生效：她只剩自己那几件工具。') : S('存好了。白名单是空的：重启 DSH 之后她只剩自己那几件工具。'))
          else if (delta > 0) setToolsSaveNote(live
            ? `存好了，现在就生效：${SELF_SHE}会多看见 ${delta} 个工具（名单一共 ${check.names.length} 个）。${tail}`
            : `存好了。重启 DSH 之后${SELF_SHE}会多看见 ${delta} 个工具（名单一共 ${check.names.length} 个）。`)
          else if (delta < 0) setToolsSaveNote(live
            ? `存好了，现在就生效：${SELF_SHE}会少看见 ${-delta} 个工具（名单一共 ${check.names.length} 个）。${tail}`
            : `存好了。重启 DSH 之后${SELF_SHE}会少看见 ${-delta} 个工具（名单一共 ${check.names.length} 个）。`)
          else setToolsSaveNote(`存好了。名单没变，还是 ${check.names.length} 个。`)
          const ownPicked = check.names.filter((n) => own.includes(n))
          if (ownPicked.length) {
            setToolsSaveNote((n) => `${n} 其中 ${ownPicked.join('、')} 是${SELF_SHE}本来就看得见的（插件把${SELF_SHE}自己的工具注册进${SELF_SHE}那一层，收窄挡不住）：加进白名单只是让兜底守卫放行它。`)
          }
          if (onlyShape && check.names.length) {
            setToolsSaveNote((n) => `${n} 这次只核对了拼写——${SELF_SHE}还没开过会话，宿主那边还给不出工具名单。名字必须一字不差。`)
          }
        } catch (e) {
          setToolsSaveErr(e.message)
        } finally { setBusy('') }
      }

      /**
       * 主人身份与 B 站登录。
       * cookie 只上行不下行——输入框永远是空的，存过之后只显示「已保存」。
       */
      const saveOwnerCard = async () => {
        setBusy('owner'); setOwNote('')
        try {
          // 2026-11-06（用户反馈）：这三格原来是「一律原样提交」，于是只粘 cookie、两格
          // 没填（或先清空了）的人，点一次保存就把 mid / 昵称覆写成空串 —— 昵称一空，
          // mentionPrefix 就返回空串，评论里再也 @ 不出来。现在只提交填了的格子。
          const body = {}
          if (owMid.trim()) body.mid = owMid.trim()
          if (owName.trim()) body.nickname = owName.trim()
          if (owCookie.trim()) body.cookie = owCookie.trim()
          if (!Object.keys(body).length) { setOwNote('三格都是空的，没东西可存。'); setBusy(''); return }
          const r = await jpost('/owner', body)
          setOwNote(r.note || (r.ok ? '存下了。' : '没存上。'))
          setOwCookie('')
          await load()
        } catch (e) { setOwNote(e.message) } finally { setBusy('') }
      }

      /**
       * 只保存「领养人」那两格（2026-11-06，用户反馈）。
       * 以前这两格唯一能存的地方挂在下面「B 站登录 → 粘贴 cookie」页签底部：
       * 停在领养人这一组里找不到，停在扫码页签里那颗键压根不渲染，填完等于白填。
       * 现在这组自带一颗，提交范围也只有这两格——不动下面那份 cookie，也不把空串写回去。
       * 存完刷一次 /owner：旧版本写脏时那句提示会跟着消失，两格也换回服务端真正存下的值。
       */
      const saveOwnerIdentity = async () => {
        setBusy('owid'); setOwIdNote('')
        try {
          const body = {}
          if (owMid.trim()) body.mid = owMid.trim()
          if (owName.trim()) body.nickname = owName.trim()
          if (!Object.keys(body).length) { setOwIdNote('两格都空着，没有可存的。'); setBusy(''); return }
          const r = await jpost('/owner', body)
          setOwIdNote(r.note || (r.ok ? '存下了。' : '没存上。'))
          if (r.ok) { flashSaved(); await load() }
        } catch (e) { setOwIdNote(e.message) } finally { setBusy('') }
      }

      const testOwner = async () => {
        setBusy('owtest'); setOwNote('')
        try {
          const r = await jpost('/owner', { test: true })
          setOwNote(r.note || (r.ok ? '可以说话。' : '还不行。'))
          // 2026-10-27：测试只认「这份 cookie 登的是谁」，不再回填领养人输入框。
          // 以前这里会把 owMid / owName 改成小号，用户手填的大号当场被冲掉。
          await load()
        } catch (e) { setOwNote(e.message) } finally { setBusy('') }
      }

      /**
       * 扫码登录（2026-11-01）。
       * 码在宿主那边生成——passport 接口没有 CORS 头，页面里 fetch 会当场被挡。
       * 这里拿到的只有一张 SVG 和一把 key；cookie 原文永远到不了页面。
       *
       * 2026-11-02：点下去之后**一定要有反馈**。以前生成失败时只往卡片里塞一行灰字，
       * 浮层根本不弹，人看到的就是「点了没反应」。现在失败也把浮层打开，
       * 里面写清为什么没有码（多半是宿主还跑着旧版插件，重启才好）。
       */
      const qrFail = (why) => {
        const msg = String(why || '没生成出来，再点一次。')
        setQrNote(msg)
        setQr({
          key: '', svg: '', expiresAt: 0,
          state: 'error', note: msg, account: null, canWrite: false,
        })
      }
      const startQr = async () => {
        setQrBusy(true); setQrNote('')
        try {
          // 刷新＝换一张：旧的那张连它攥着的 cookie 一起丢掉，不留两把钥匙。
          // 但 drop 失败要留痕（2026-11-02）：以前这里 .catch(() => {}) 把 404 也吃了，
          // 宿主根本没装这个插件版本时，界面上一点线索都没有。
          if (qr?.key) {
            jpost('/bili/qr/drop', { key: qr.key })
              .catch((e) => console.warn('[dsh-fish] 丢掉旧二维码失败：', e?.message || e))
          }
          const r = await jpost('/bili/qr', {})
          if (!r?.ok) { qrFail(r?.why); return }
          setQr({
            key: r.key,
            svg: r.svg,
            expiresAt: Number(r.expiresAt ?? (Date.now() + (Number(ow?.qrTtlMs) || 180_000))),
            state: 'waiting',
            note: '',
            account: null,
            canWrite: false,
          })
        } catch (e) {
          // 404/405 = 宿主还跑着旧版插件，新路由没注册上（405 是宿主对未注册前缀的默认应答）。
          // 说人话，别让人对着「HTTP 405」猜要不要重启。
          const m = String(e?.message || e)
          qrFail(/HTTP (404|405)/.test(m)
            ? '宿主还没加载这一版插件（多半是没重启）。完全退出 DSH 再打开，然后重新点一次。'
            : m)
        } finally { setQrBusy(false) }
      }

      /** 关浮层＝放弃这次登录：让宿主把那张码和攥着的 cookie 一起忘掉。 */
      const closeQr = () => {
        const key = qr?.key
        setQr(null); setQrNote('')
        if (key) jpost('/bili/qr/drop', { key }).catch(() => {})
      }

      /** 人点了「确认」才写盘——扫码成功只是把 cookie 攥在宿主内存里。 */
      const saveQrLogin = async () => {
        if (!qr?.key) return
        setQrBusy(true); setQrNote('')
        try {
          const r = await jpost('/bili/qr/save', { key: qr.key })
          if (!r?.ok) { setQrNote(r?.why || r?.error || '没存上。'); return }
          setQr(null)
          setOwNote(r.note || '存下了。')
          await load()
        } catch (e) { setQrNote(e.message) } finally { setQrBusy(false) }
      }

      /** 清除登录：cookie 与「登的是谁」一起清，别留一个会误导人的旧名字。 */
      const clearLogin = async () => {
        setBusy('owclear'); setOwNote('')
        try {
          const r = await jpost('/owner', { cookie: '' })
          setOwNote(r.note || '清掉了。')
          await load()
        } catch (e) { setOwNote(e.message) } finally { setBusy('') }
      }

      const wake = async () => {
        setBusy('wake'); setNote('')
        try {
          const r = await jpost('/wake')
          setNote(r.ok ? '已叫醒。' : `没叫：${r.why || ''}`)
          await load()
        } catch (e) {
          setErr(e.message)
        } finally { setBusy('') }
      }

      // 2026-11-17（用户 m00796）：「现在去看积压的视频」——不是叫醒，是单独开一个
      // 翻一翻回合，把还没摆过的视频标题摆给她挑。wakesPerDay=0 时 /wake 叫不醒，
      // 这个按钮不受那条限制。
      const browseNow = async () => {
        setBusy('browse-now'); setNote('')
        try {
          const r = await jpost('/browse-review')
          setNote(r.ok ? `摆出了 ${r.count} 条。` : (r.why === '没有要整理的' ? '没有积压的视频，不用整理。' : `没摆：${r.why || ''}`))
          await load()
        } catch (e) {
          setErr(e.message)
        } finally { setBusy('') }
      }

      // ---- P3-1：跟她说一句话 ----
      const send = async () => {
        const t = sayText.trim()
        if (!t) return
        setBusy('say'); setNote(''); setSaid([])
        try {
          const r = await jpost('/say', { text: t })
          setSaid(r.said || [])
          setSayText('')
          setNote(r.said?.length ? '' : (r.note || '大肥鱼这次没说话。'))
          await load()
        } catch (e) {
          setErr(e.message)
        } finally { setBusy('') }
      }

      // 一条规则被驳回几次之后就不再自动提：unlock.js 的 offerLimits 永远给两档冷却（retryDays 两个数），
      // offerDueDay 在驳回次数到了档数时回 null。cooldownDays 只改天数，不改档数。
      const RULE_REJECT_MAX = 2
      const rejectsOf = (ruleId) => (rules?.history || [])
        .filter((x) => x && x.rule === ruleId && x.verdict === 'reject').length

      // ---- R3：裁决她提上来的那张申请 ----
      // 批准会立刻重写身份文档，她下一次开口就看得见"这件事现在可以了"。
      const decide = async (verdict) => {
        setBusy('decide')
        setErr('')
        // 点之前先记下这条规则已经被驳回过几次：回执要说清这一次是不是最后一次。
        const rule = rules?.pending?.rule || ''
        const left = RULE_REJECT_MAX - rejectsOf(rule) - 1
        try {
          const r = await jpost('/decide', { verdict })
          if (r && r.error) throw new Error(r.error)
          setNote(verdict === 'approve'
            ? S('答应了，下一次开口她就知道这件事现在可以了。')
            : rules?.offersOn === false
              ? S('记下了「这次不行」。申请通道现在关着，她不会再自动提。')
              : left > 0
                ? `记下了「这次不行」。条件还够的话，过几天${SELF_SHE}可能再提一次；再驳回 ${left} 次就不再自动提。`
                : S('记下了「这次不行」。这条已经驳回到上限，以后她不会再自动提了。'))
          await load()
        } catch (e) {
          setErr(e.message || String(e))
        } finally { setBusy('') }
      }

      // ---- P3-2：信箱已读 ----
      const markInbox = async () => {
        setBusy('inbox')
        try { await jpost('/inbox'); await load() } catch (e) { setErr(e.message) } finally { setBusy('') }
      }

      // ---- P4：把她放回第一天 ----
      // 两步：先读"将要封存什么"给他看，再要求他按第二次（真按钮）。
      // 不做 undo —— 但旧数据是**改名封存**，不是删，所以真后悔了还能从
      // 同级目录的 dsh-fish-backups/reset-* 里整包搬回来。
      const askReset = async () => {
        setBusy('reset-ask'); setNote(''); setResetMsg(null)
        try {
          const info = await jget('/reset')
          setResetInfo(info)
          setResetPending(info?.pending ?? null)
          setResetAsk(true)
        } catch (e) { setErr(e.message) } finally { setBusy('') }
      }
      // ---- 导入别人养过的大肥鱼（2026-10-27，用户 m03170）----
      // 先读「现在能不能导 + 交接单模板」，再让用户粘贴/上传，最后才写。
      // 为什么不做一键上传文件：宿主的文件选择要另一套接口，而这是一次性动作，
      // 让他把文本贴进来最省事，也不给插件多一条读文件的通路。
      const askImport = async () => {
        setImportBusy('ask'); setNote('')
        try {
          const i = await jget('/import')
          setImportInfo(i)
          // 模板只在第一次填进去，之后不再覆盖用户已经写的/贴的内容
          setImportText((cur) => (cur ? cur : (i.template || '')))
          setImportAsk(true)
        } catch (e) { setErr(e.message) } finally { setImportBusy('') }
      }
      const doImport = async () => {
        setImportBusy('go'); setNote(''); setImportNote('')
        try {
          const r = await jpost('/import', { text: importText })
          setImportAsk(false)
          // note 用 <pre class="ok"> 渲染，单行说完；细节放 importNote
          const bits = []
          if (r.name) bits.push(`${SELF_SHE}现在管你叫「${r.name}」`)
          // 「这次新放行几个」和「名单现在共几个」分开说：只报总数时，原来放行 3 个、
          // 交接单带 2 个（1 个重复）会写成「工具白名单 4 个」，像是这次带进来 4 个。
          if (r.toolsError) {
            // 写配置失败：tools 是交接单里写的那几个，一个都没放行。不能写成「这次新加 0 个」。
            bits.push(`工具白名单没写进去（${r.toolsError}），交接单里的 ${r.tools?.length ?? 0} 个工具这次都没放行，要的话到「插件」页的「${SELF_SHE}能用的工具」里自己加`)
          } else if (r.tools?.length) {
            const added = Array.isArray(r.toolsAdded) ? r.toolsAdded.length : 0
            bits.push(`工具白名单这次新加 ${added} 个，现在一共 ${r.tools.length} 个`)
          }
          setNote(`人设接过来了。${bits.length ? bits.join('，') + '。' : ''}从第 ${r.day} 天开始。`)
          setImportNote(S('她的人设下一轮就生效（身份是每轮现读的）。工具白名单存好也当场生效，不用重启。'))
          await load()
        } catch (e) {
          setImportNote(e.message)
        } finally { setImportBusy('') }
      }

      // 下载交接单模板（2026-10-27，用户 m04565）：
      // 用户的原话是「出一个导入人设的提示词模版，点一下下载到本地，然后可以拿给那个要导入
      // 人设的 ai 去写对应它自己的提示词」。所以模板不是给人照着填的表格，是一份**给对面 AI 的
      // 说明书** —— 上面写着怎么写、不要写什么，下面才是三节空表格。
      // 一键下载成 .md，直接丢给对面那个 AI 就行。
      const downloadTemplate = async () => {
        try {
          const i = importInfo?.template ? importInfo : await jget('/import')
          const tpl = i.template || ''
          if (!tpl) { setImportNote('没读到模板。'); return }
          if (typeof document === 'undefined' || typeof Blob === 'undefined') {
            setImportNote('这个环境不支持下载。'); return
          }
          const blob = new Blob([tpl], { type: 'text/markdown;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = '大肥鱼-交接单.md'
          a.click()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
          setImportNote(S('交接单已下载。把它发给「现在养着她的那个 AI」，让它照着上面的说明填三节，填完再贴回这里。'))
        } catch (e) { setImportNote(e.message) }
      }

      const doReset = async () => {
        setBusy('reset'); setNote(''); setResetMsg(null)
        try {
          const r = await jpost('/reset', { confirm: 'reset' })
          setResetAsk(false)
          // issue #65：重开一局之后「能不能接别人养过的」要重新问服务器，
          // 不然界面还挂着重置前的 canImport:false。
          setImportInfo(null)
          // 2026-11-28（外部报告）：运行中搬不动是常态（日志/心跳/备份正开着文件），
          // 服务端这时回 200 + ok:false + pending:true——意向已经排好，下次启动先搬。
          // 这不是错误，别用红字吓人；把「已排好」说清楚，并说明怎么会现在就生效。
          if (r.ok === false) {
            setResetPending(r.pendingInfo ?? { phase: 'armed', armedAt: new Date().toISOString() })
            setResetMsg({ tone: 'warn', text: r.note || `没搬成${r.code ? `（${r.code}）` : ''}。已经排好：下次启动 DSH 时会先搬。` })
            return
          }
          setResetPending(null)
          // 没搬东西（movedTo 为空）只有一种情况：本来就没有档。不拿服务端的 note 当开头——
          // 它自己也说了一遍去哪叫醒，和下面那句叠在一起，按钮名字还是旧的。
          const head = r.movedTo ? `已重开。旧的都在：${r.movedTo}` : '已重开。本来就没有旧档，没有东西要搬。'
          // 单行：这个回执用 <pre class="ok"> 渲染，换行会撑出一块绿色告示，不如一句话说清。
          // 2026-10-26（m01426 真机反馈）：重置会把新会话建出来，也会顺手叫一声，但**侧栏仍然看不见**——
          // 宿主的 sessionVisible 规则是「空白会话只有成为当前会话才显示」，而插件用 API 建的会话永远
          // 不会成为 current。实测只有用户自己点一次「叫醒大肥鱼」才会出现。所以提示以这一步为准，
          // 不再承诺「侧栏已经冒出」。
          const tail = r.freshError
            ? ` 新会话没建出来：${r.freshError}`
            : (r.retiredError
              ? ` 旧会话没收干净：${r.retiredError}。到「状态」页点一下「现在叫醒 XM」，${SELF_SHE}开一次口，侧栏里才看得见新会话。`
              : S(' 侧栏这会儿还看不到她——到「状态」页点一下「现在叫醒大肥鱼」，她开一次口，「跟大肥鱼说话」才会出现在侧栏里。'))
          // 2026-12-02（外部反馈：重置之后看过的视频还是老的）：旧档已经被整目录搬去
          // dsh-fish-backups/reset-*，事件流里那些 watched:/look:/browse: 一条都不剩，
          // 服务端 /history 早就回空了——可界面上这张卡还停在重置前那一份，因为它是
          // load() 灌的，而 load() 只在打开设置页时跑一次。不重读就等于让人以为
          // 「重置没生效」。所以重置成功之后立刻重新读一遍盘，账本行数、日记、报告、
          // 看过的视频、她的东西这些会自己回到 0。
          // 筛选状态一并清干净：换了一局，之前挑的那一天 / 那个搜索词都已经不属于这局了，
          // 留着会停在「对上的 0 条」上，看起来像搜坏了（跟 pickHistDays 里同一个理由）。
          setHistPage(0)
          setHistPick('')
          setHistQ('')
          setHistOpen(false)
          setHistHint('')
          setHistMonth('')
          histQRef.current = ''
          if (histQTimer.current) { clearTimeout(histQTimer.current); histQTimer.current = null }
          setResetMsg({ tone: 'ok', text: `${head}${tail}` })
          // 换局清理缓存；其它页签下次进入时再取，旧请求不得把上一局灌回来。
          // 重读失败不该把「已重开」这条回执换成红字——数据其实没问题，只是这一屏没刷新。
          await load(true).catch(() => {})
        } catch (e) {
          setResetMsg({ tone: 'err', text: e.message })
        } finally { setBusy('') }
      }

      // 撤销一次排着的重开（2026-11-28）：意向书在数据目录之外，取消就是删掉它。
      const doResetCancel = async () => {
        setBusy('reset-cancel'); setResetMsg(null)
        try {
          const r = await jpost('/reset/cancel', { confirm: 'reset' })
          setResetPending(r.pending ?? null)
          setResetMsg({ tone: 'ok', text: r.note || '已取消。' })
        } catch (e) {
          setResetMsg({ tone: 'err', text: e.message })
        } finally { setBusy('') }
      }

      // 会话被用户归档之后，插件不再自动重开（0.6.8）。必须有个明说的入口，
      // 否则「收起来」就真的变成「再也回不去」。它只建新会话，不动任何文件。
      const doRebuild = async () => {
        setBusy('rebuild'); setNote('')
        try {
          const r = await jpost('/home/rebuild', { confirm: 'rebuild' })
          if (!r.ok) setNote(`没搭成：${r.error || r.note || ''}`)
          else if (r.woke) setNote(S('搭好了，也叫了她一声——侧栏里等她说出第一句就会出现。'))
          else setNote(S('搭好了。到「状态」页点一下「现在叫醒大肥鱼」，她开一次口，侧栏里才看得见这条会话。'))
          await load()
        } catch (e) {
          setErr(e.message)
        } finally { setBusy('') }
      }

      const s = state
      const kv = (pairs) => h('div', { className: 'kv' },
        pairs.filter(Boolean).flatMap(([k, v]) => [h('b', { key: 'k' + k }, k), h('span', { key: 'v' + k }, v)]))

      // 时段行（2026-10-23 加）：三个时段用同样的控件，省得三处各写一遍还对不齐。
      // type=time 在浏览器里自带时间选择器；跨零点（22:00→02:00）是允许的，由服务端判定。
      const timeRow = (label, from, to, setFrom, setTo, hint) =>
        h('label', null, label,
          h('input', { type: 'time', value: from, onChange: (e) => setFrom(e.target.value) }),
          h('span', { className: 'dim' }, '到'),
          h('input', { type: 'time', value: to, onChange: (e) => setTo(e.target.value) }),
          hint ? h('span', { className: 'dim' }, hint) : null)

      // ---- 表单控件（2026-10-23 重做）----
      // 只用 React.createElement，不引任何依赖：这一节跑在宿主的客户端沙箱里。
      function Toggle(o) {
        return h('div', { className: 'fld' },
          h('div', { className: 'fl' },
            h('span', { className: 'flabel' }, o.label),
            o.hint ? h('span', { className: 'fhint' }, o.hint) : null),
          h('button', {
            type: 'button',
            className: 'sw' + (o.on ? ' on' : ''),
            role: 'switch',
            // 2026-12-01：dsh-Go 的网页版会给 [data-slot="main"] 里的 button 兜 44×44
            // 的触控最小尺寸；开关是固定 40×22 的胶囊，被撑高会变成一块竖着的圆角砖。
            // 这一颗自己退出那条规则，窄屏样式里再把胶囊抬到 46×28。
            'data-dsh-adapt': 'off',
            'aria-checked': o.on ? 'true' : 'false',
            onClick: () => o.onChange(!o.on),
          }, h('span', { className: 'knob' })))
      }
      function Num(o) {
        const cur = Number(o.value || 0)
        const step = o.step || 1
        // 空串/非数字（比如把框清空）不当成 0，落到下限；否则会显示 「NaN」。
        const clamp = (n) => {
          const v = Number(n)
          const base = Number.isFinite(v) ? v : o.min
          return String(Math.min(o.max, Math.max(o.min, base)))
        }
        return h('div', { className: 'fld' },
          h('div', { className: 'fl' },
            h('span', { className: 'flabel' }, o.label),
            o.hint ? h('span', { className: 'fhint' }, o.hint) : null),
          h('div', { className: 'row', style: { gap: '6px' } },
            h('button', { className: 'step', onClick: () => o.onChange(clamp(cur - step)) }, '−'),
            h('input', {
              type: 'number', min: o.min, max: o.max, step, value: o.value,
              onChange: (e) => o.onChange(e.target.value),
              // 2026-10-24: 打字不受 input 的 min/max 约束（浏览器只当校验提示），
              // 离开输入框时按上下限收敛一次，免得界面显示 9999、保存后又被服务端改成上限。
              // 2026-11-15：收敛时把「你填的数超出范围、已按 X 算」说出来（见 numNote）。
              onBlur: (e) => {
                const raw = String(e.target.value ?? '').trim()
                const was = Number(raw)
                const fixed = clamp(raw)
                o.onChange(fixed)
                if (raw === '' || !Number.isFinite(was) || (was >= o.min && was <= o.max)) return
                setNumNote(`「${o.label}」的范围是 ${o.min}–${o.max}，你填的 ${was} 超出去了，已按 ${fixed} 算；原来那个数没有保存。`)
                if (typeof clearTimeout === 'function' && numNoteTimer.current) clearTimeout(numNoteTimer.current)
                if (typeof setTimeout === 'function') numNoteTimer.current = setTimeout(() => setNumNote(''), 8000)
              },
            }),
            h('button', { className: 'step', onClick: () => o.onChange(clamp(cur + step)) }, '+'),
            o.unit ? h('span', { className: 'dim' }, o.unit) : null))
      }
      function Sel(o) {
        return h('div', { className: 'fld' },
          h('div', { className: 'fl' },
            h('span', { className: 'flabel' }, o.label),
            o.hint ? h('span', { className: 'fhint' }, o.hint) : null),
          h('select', { value: String(o.value), onChange: (e) => o.onChange(e.target.value) },
            ...o.options.map((v) => h('option', { key: String(v), value: String(v) },
              o.fmt ? o.fmt(v) : String(v)))))
      }
      function Text(o) {
        return h('div', { className: 'fld', style: o.wide ? { gridColumn: '1 / -1' } : undefined },
          h('div', { className: 'fl' },
            h('span', { className: 'flabel' }, o.label),
            o.hint ? h('span', { className: 'fhint' }, o.hint) : null),
          h('input', { type: 'text', value: o.value, placeholder: o.placeholder,
            onChange: (e) => o.onChange(e.target.value) }))
      }
      function TimeRange(o) {
        // 2026-11-06（0.9.2 反馈）：原生时间框跟随系统 12 小时制，00:00 显示成
        // 「上午 12:00」——中文用户会读成中午十二点，于是以为窗口是 12:00–23:00，
        // 再看到凌晨五点醒来就当成 bug。输入框保留（有选择器），下面补一行
        // 24 小时制把值说死；跨零点时标明「次日」。
        const hhmm = (v) => {
          const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? ''))
          return m ? `${m[1].padStart(2, '0')}:${m[2]}` : ''
        }
        const from = hhmm(o.from)
        const to = hhmm(o.to)
        const nextDay = from && to && to < from ? '次日 ' : ''
        const toMin = (s) => {
          const [a, b] = s.split(':').map(Number)
          return a * 60 + b
        }
        const span = from && to && from !== to ? (toMin(to) - toMin(from) + 1440) % 1440 : 0
        const dur = span === 0 ? ''
          : span % 60 === 0 ? `${span / 60} 小时` : `${Math.floor(span / 60)} 小时 ${span % 60} 分`
        return h('div', { className: 'fld' },
          h('div', { className: 'fl' },
            h('span', { className: 'flabel' }, o.label),
            o.hint ? h('span', { className: 'fhint' }, o.hint) : null),
          h('div', { className: 'row', style: { gap: '6px' } },
            h('input', { type: 'time', value: o.from, onChange: (e) => o.onFrom(e.target.value) }),
            h('span', { className: 'dim' }, '到'),
            h('input', { type: 'time', value: o.to, onChange: (e) => o.onTo(e.target.value) })),
          from && to
            ? h('div', { className: 'dim', style: { fontSize: '12px', marginTop: '2px' } },
                `24 小时制：${from} → ${nextDay}${to}${dur ? `（${dur}）` : ''}`)
            : null,
          from && to && from === to
            ? h('div', { style: { fontSize: '12px', marginTop: '2px', color: '#e5534b' } },
                '开始和结束不能是同一时刻。要全天，请设 00:00–23:59。')
            : null)
      }

      // 工具面：把限制的理由写给用户看，给一个总开关，另留一处额外放行口。
      // 2026-10-24 起这条限制是真的（restrict 37→8，另有一道 guard 兜底），
      // 所以界面上的说法从「还没打通」改成「已经做到」——配置不许撒谎。
      // 定时工具是宿主给的、默认不放（用户 m04504）：用户自己加进白名单之后，
      // 这里才改口说「她能自己定提醒」——界面不替配置撒谎。
      const scheduleOn = (toolsAllowSaved ?? []).some((n) => String(n).trim() === 'schedule_create')

      // ---- 工具分组（2026-11-04，issue #20）----
      // 以前这里只有一个空输入框：用户既不知道这台机器上到底有哪些工具，也不知道该填哪个，
      // 只能去翻日志或者凭猜。现在按来源分组摆出来，点一下就是加/减白名单；
      // 输入框留着当手工兜底（批量粘贴、填还没注册的名字）。
      const allowList = String(toolsAllowText || '').split(',').map((s) => s.trim()).filter(Boolean)
      const toggleTool = (name) => {
        const next = allowList.includes(name) ? allowList.filter((n) => n !== name) : [...allowList, name]
        setToolsAllowText(next.join(', '))
        setToolsSaveNote('')
        setToolsSaveErr('')
      }
      const herList = Array.isArray(toolsHerTools) ? toolsHerTools : []
      // 只在特定场合才交给她的那几件（服务端现算：这一版注册了哪些 + 各自的场合说明）。
      // 它们不进「她自己本来就有的」那组（那组说的是家里随时能用的），也不能掉进
      // 「装了但没放行」——用户会以为得在这里点一下才给得了她。
      const herSceneList = (Array.isArray(toolsHerScene) ? toolsHerScene : [])
        .map((t) => (typeof t === 'string' ? { name: t, why: '' } : t))
        .filter((t) => t && t.name)
      const sceneWhy = new Map(herSceneList.map((t) => [t.name, t.why]))
      const herSet = new Set([...herList, ...herSceneList.map((t) => t.name)])
      const ownSet = new Set(toolsOwnLayer ?? [])
      // 她自己的工具这一局在不在她手上（issue #69 第 9 条）：herTools 只说「哪些是她的」，
      // 守卫放行的是启动时算定的 allowNow，真下给宿主的是 effective。不在这两份里的，
      // 摆进「不用放行」就是在替守卫撒谎——关着梦启动时的 her_dream、宿主这次没有的 read_image。
      // 服务端没给 allowNow（收窄这一局没在管，或老版本）时照旧全算在手上。
      const allowNowList = Array.isArray(toolsAllowNow) ? toolsAllowNow : null
      const effNowList = Array.isArray(toolsEffective) && toolsEffective.length ? toolsEffective : null
      const inHandNow = (n) => !allowNowList || (allowNowList.includes(n) && (!effNowList || effNowList.includes(n) || ownSet.has(n)))
      // 宿主没给 visible（skippedSure 为 false）时，守卫放行、没下给 restrict 的名字分不清是这次没注册，
      // 还是在她自己那一层（那样她照样看得见）。跟自检「手上的工具」同一个口径：单列一组，不说定论。
      const unsureNow = (n) => toolsSkippedSure === false && Boolean(allowNowList) && allowNowList.includes(n) &&
        Boolean(effNowList) && !effNowList.includes(n) && !ownSet.has(n)
      const herHere = herList.filter(inHandNow)
      const herUnsure = herList.filter((n) => !inHandNow(n) && unsureNow(n))
      const herAway = herList.filter((n) => !inHandNow(n) && !unsureNow(n))
      const herAwaySet = new Set([...herAway, ...herUnsure])
      // 这一局守卫没放行 her_dream（关着梦启动的）。
      const dreamHeld = Boolean(allowNowList) && !allowNowList.includes('her_dream')
      // 这一局收窄在不在管：按 /tools 的 allowNow 说（守卫启动时就定了），不按盘上的开关——
      // 拨了开关、还没重启的那段时间两者不一样。名单没读到是 null，只能按开关说。
      const runRestrict = toolsLoad === 'ok' && toolsRunKnown ? Array.isArray(toolsAllowNow) : null
      const blockedAll = (toolsBlocked ?? []).map((b) => (typeof b === 'string' ? { name: b } : b)).filter((b) => b && b.name)
      // 她自己的、这一局不在手上的那几件单列一组，被挡的次数挂在那边：
      // 同一个名字摆两次，一边说「不用放行」一边说「被挡下来过」，用户分不清该信哪个。
      const blockedCount = new Map(blockedAll.map((b) => [b.name, b.count]))
      const blockedList = blockedAll.filter((b) => !herAwaySet.has(b.name))
      const blockedSet = new Set(blockedList.map((b) => b.name))
      const knownList = Array.isArray(toolsKnown) ? toolsKnown : []
      // 她自己那几件和 own 层都单独摆，剩下的才是「装了但没放行」的全量名单。
      // 被挡过的那几只已经在最后一组里挂着次数了，这里不再重复摆一遍——
      // 同一个名字在屏幕上出现两次，用户会以为它们是两个不同的东西。
      const otherList = knownList.filter((n) => !herSet.has(n) && !ownSet.has(n) && !blockedSet.has(n)).sort()
      const ownList = (toolsOwnLayer ?? []).filter((n) => !blockedSet.has(n))

      // ---- 名字多的那一组按前缀收起来（2026-11-04，用户反馈）----
      // 真机上「装了但没放行」能有一百多个名字，全摊开等于没有界面。
      // 归类只按名字本身（第一个下划线之前那截）算一族，不去猜每个工具是干什么的——
      // 猜错了分类比不分类更糟，而且工具名一改分类就全乱。
      // 一族里只有一只的并进「零散」，免得每个孤名占一行标题。
      const famOf = (name) => {
        const i = String(name).indexOf('_')
        return i > 0 ? String(name).slice(0, i) : ''
      }
      const famBuckets = new Map()
      for (const n of otherList) {
        const f = famOf(n)
        if (!famBuckets.has(f)) famBuckets.set(f, [])
        famBuckets.get(f).push(n)
      }
      const loose = []
      const fams = []
      for (const [f, names] of famBuckets) {
        if (f && names.length >= 2) fams.push({ fam: f, names })
        else loose.push(...names)
      }
      fams.sort((a, b) => b.names.length - a.names.length || a.fam.localeCompare(b.fam))
      loose.sort()
      // ---- 按族一键补齐（issue #191 方案 C，2026-12-02）----
      // 报告人那台机器上装了 dsh-master，21 个 `master_*` 一句都调不动：白名单是显式
      // 放行名单，插件升级新加一族工具就得有人手工再来填一遍——而且不填的时候她只是
      // 答「这件事我做不到」，用户看不出是名单少了名字。
      //
      // 补齐只补**这一族里她这台机器上真有的那些**（otherList 就是从 known 里筛出来的），
      // 不补「已知的全部名字」：后者会写进这台机器上不存在的名字，下一次存盘又被
      // sanitize 丢掉，界面来回跳。
      //
      // 只补不放行的那部分（`!allowList.includes`）——已经放行的点一下不该变成「改成只放行它」。
      const famMissing = (names) => names.filter((n) => !allowList.includes(n))
      const fillFam = (names) => {
        const add = famMissing(names)
        if (!add.length) return
        setToolsAllowText([...allowList, ...add].join(', '))
        setToolsSaveNote('')
        setToolsSaveErr('')
      }
      const fillAllFams = () => {
        const add = [...famMissing(fams.flatMap((g) => g.names)), ...famMissing(loose)]
        if (!add.length) return
        setToolsAllowText([...allowList, ...add].join(', '))
        setToolsSaveNote('')
        setToolsSaveErr('')
      }
      const missingTotal = famMissing(fams.flatMap((g) => g.names)).length + famMissing(loose).length
      // 默认全收着。已经点开的就记住——保存/刷新一次页面不该把用户翻到一半的组收回去。
      const famOpen = (fam) => toolsOpenFams[fam] === true
      const toggleFam = (fam) => setToolsOpenFams((prev) => ({ ...prev, [fam]: !prev[fam] }))
      const allFamsOpen = fams.length > 0 && fams.every((g) => famOpen(g.fam))
      // 只在族这一层翻，别把外层「这台机器上还有这些」的状态一起清掉——
      // 清掉的话点一次「全部展开」反而把整块收起来了。
      const toggleAllFams = () => {
        setToolsOpenFams((prev) => {
          const next = { ...prev }
          for (const g of fams) next[g.fam] = !allFamsOpen
          if (loose.length) next['__loose'] = !allFamsOpen
          return next
        })
      }
      // away：她自己的、这一局没交到她手上的。分三种：
      //   · 守卫没放行的（allowNow 里没有：新启动时的 her_say 之类）——白名单里填上它，
      //     按「保存设置」存好，守卫当场就放行（0.9.8 起不用重启），所以能点；
      //   · her_dream 例外：#64 定下收窄里的梦跟着「允许她记梦」走。点进白名单的话守卫就一直放行它，
      //     关掉梦也挡不住，身份文档、工具自己的回答又对不上（「梦这一项关着」）。所以只读，提示指到那颗开关；
      //   · 守卫放行、只是宿主这次没给的（effective 里没有，比如没挂附件服务时的 read_image）——
      //     白名单帮不上，只读。
      // unsure：见 unsureNow，只读。
      const awayFixable = (name) => name !== 'her_dream' && Boolean(allowNowList) && !allowNowList.includes(name)
      const lockedKind = (kind, name) => kind === 'her' || kind === 'scene' || kind === 'unsure' || (kind === 'away' && !awayFixable(name))
      const blockedNote = (count) => (count ? `（伸手被挡过 ${count} 次）` : '')
      const toolChip = (name, kind, count) => h('button', {
        key: `${kind}:${name}`,
        className: `chip${kind === 'her' || kind === 'scene' ? ' on her' : ''}${kind === 'away' || kind === 'unsure' ? ' her' : ''}${allowList.includes(name) && !lockedKind(kind, name) ? ' on' : ''}${kind === 'blk' ? ' blk' : ''}`,
        title: kind === 'her'
          ? S('她现在实际有的原生工具，不用放行')
          : kind === 'away'
            ? (awayFixable(name)
                ? `${SELF_SHE}自己的工具，这一局守卫没放行它${blockedNote(count)}。点一下填进白名单，按「保存设置」存好就放开（当场生效，不用重启）。`
                : name === 'her_dream' && dreamHeld
                  ? (dreamEnabled
                      ? `${SELF_SHE}自己的工具，跟着「允许${SELF_SHE}记梦」走，不走白名单${blockedNote(count)}。这一局 DSH 启动时梦是关着的；现在开着，重启 DSH 就回到${SELF_SHE}手上，不用填白名单。`
                      : `${SELF_SHE}自己的工具，跟着「允许${SELF_SHE}记梦」走，不走白名单${blockedNote(count)}。「允许${SELF_SHE}记梦」关着，它本来就不在${SELF_SHE}手上；想让${SELF_SHE}记梦，打开那颗开关再重启 DSH。`)
                  : S('她自己的工具，宿主这一局没交给她；白名单里加它也没用。为什么不在，见这组上面那句。'))
          : kind === 'unsure'
            ? S('她自己的工具，守卫放行它；宿主没告诉插件她看得见哪些工具，说不准这一局在不在她手上：可能这次没注册，也可能在她自己那一层（那样她照样看得见）。让她用一次就知道；白名单帮不上。')
          : kind === 'scene'
            // 场合说明是服务端给的（lib/toolreg.js 的 SCENE_TOOLS）——工具加进来时
            // 写一次，界面这里不用再抄一遍，免得两边说的不是一回事。
            ? `${sceneWhy.get(name) || '只在那种场合才用得上'}所以它只在那种场合交给${SELF_SHE}，家里没有；不用放行，点也点不进白名单。`
            : kind === 'blk'
              ? `这一局被兜底守卫挡下来过${count ? ` ${count} 次` : ''}——${SELF_SHE}当时答的就是「这件事我做不到」`
              : '点一下加进/移出白名单',
        disabled: lockedKind(kind, name),
        onClick: lockedKind(kind, name) ? undefined : () => toggleTool(name),
      }, kind === 'blk' && count > 1 ? `${name} ×${count}` : name)
      const groupOf = (title, hint, nodes) => (nodes && nodes.length
        ? [h('div', { className: 'grouphd' }, title),
           hint ? h('div', { className: 'grouphd', style: { marginTop: '2px' } }, hint) : null,
           h('div', { className: 'chips' }, nodes)]
        : [])
      // 一族一行的折叠条：点标题展开这一族，右边挂个数。
      // `extra` 是跟「补齐」那颗按钮并排时要的样式（famhd 自己是 width:100%，
      // 放进 flex 行里会把右边那颗挤出去）。
      const famRow = (key, label, count, open, onToggle, extra) => h('button', {
        type: 'button',
        key,
        className: `famhd${open ? ' open' : ''}`,
        onClick: onToggle,
        ...(extra ? { style: extra } : null),
      },
      h('span', { className: 'famcaret' }, open ? '▾' : '▸'),
      h('span', { className: 'famname' }, label),
      h('span', { className: 'famcnt' }, String(count)))
      // 族标题右边那颗「补齐」：只在这一族还有没放行的名字时出现。
      const famFill = (names) => {
        const add = famMissing(names)
        if (!add.length) return null
        return h('button', {
          type: 'button',
          className: 'famfill',
          title: `把「${names[0]}」这一族里还没放行的 ${add.length} 个名字一次填进白名单（还要按「保存设置」才生效）`,
          onClick: () => fillFam(names),
        }, `补齐 ${add.length}`)
      }
      // 「装了但没放行」单独折一层：真机上能有一百多个，摊开就没法看了。
      // 外层收着，点开才看见有哪些族；族再各自收着，点哪族开哪族。
      const otherOpen = famOpen('__other')
      const otherGroups = otherOpen
        ? [
            h('div', { key: 'famall', className: 'row', style: { gap: '8px', margin: '6px 0 2px' } },
              h('button', { type: 'button', onClick: toggleAllFams }, allFamsOpen ? '全部收起' : '全部展开'),
              missingTotal
                ? h('button', {
                    type: 'button',
                    className: 'famfill',
                    title: '把这一整块里还没放行的名字全部填进白名单（填完还要按「保存设置」）',
                    onClick: fillAllFams,
                  }, `全部补齐 ${missingTotal}`)
                : null),
            ...fams.flatMap((g) => [
              h('div', { key: `famrow:${g.fam}`, className: 'row', style: { gap: '6px', alignItems: 'center' } },
                famRow(`fam:${g.fam}`, `${g.fam}_…`, g.names.length, famOpen(g.fam), () => toggleFam(g.fam), { flex: '1', minWidth: '0' }),
                famFill(g.names)),
              famOpen(g.fam)
                ? h('div', { key: `chips:${g.fam}`, className: 'chips' }, g.names.map((n) => toolChip(n, 'other')))
                : null,
            ]),
            loose.length
              ? h('div', { key: 'famrow:__loose', className: 'row', style: { gap: '6px', alignItems: 'center' } },
                  famRow('fam:__loose', '零散的（凑不成一族）', loose.length, famOpen('__loose'), () => toggleFam('__loose'), { flex: '1', minWidth: '0' }),
                  famFill(loose))
              : null,
            loose.length && famOpen('__loose')
              ? h('div', { key: 'chips:__loose', className: 'chips' }, loose.map((n) => toolChip(n, 'other')))
              : null,
          ]
        : []
      const chipSection = (herList.length || herSceneList.length || knownList.length || blockedList.length)
        ? h('div', { style: { marginTop: '10px' } },
            // 用户明确要求写在明面上：点名字只是起草，不按保存不生效。
            h('div', { className: 'chipsnote' },
              '点名字只是填进下面的框，还没生效；按「保存设置」存好就当场生效（当前会话也算，不用重启）。'),
            ...groupOf(S('她现在实际有的原生工具（不用放行）'), null, herHere.map((n) => toolChip(n, 'her'))),
            ...groupOf(
              S('她自己的，这一局不在她手上'),
              // 按这组里真有的几种说，不摆用不上的话。
              [
                '守卫的名单存一次换一次，不用重启。',
                dreamHeld && herAway.includes('her_dream')
                  ? S('her_dream 跟着「允许她记梦」走，不走白名单：梦关着时启动就没有它，开着梦重启 DSH 才回到她手上。')
                  : '',
                herAway.some((n) => !awayFixable(n) && !(n === 'her_dream' && dreamHeld))
                  ? S('宿主这次没给的（比如没挂附件服务时的 read_image）交不到她手上，白名单也帮不上。')
                  : '',
                herAway.some(awayFixable)
                  ? S('能点的是守卫没放行的，点进白名单、按「保存设置」存好就回到她手上（当场生效，不用重启）。')
                  : '',
              ].join(''),
              herAway.map((n) => toolChip(n, 'away', blockedCount.get(n))),
            ),
            ...groupOf(
              S('她自己的，说不准这一局在不在她手上'),
              S('守卫放行这几件，但宿主没告诉插件她看得见哪些工具，分不清：可能这次没注册（比如没挂附件服务时的 read_image），也可能在她自己那一层（那样她照样看得见）。让她用一次就知道；白名单帮不上。'),
              herUnsure.map((n) => toolChip(n, 'unsure')),
            ),
            // 只在出门那趟才给她的那几件（2026-11-08，用户 m00002）。
            // 以前它们连名字都不出现——用户以为新工具没装上。
            ...groupOf(
              S('只在特定场合才给她的（不用放行）'),
              herSceneList.length
                ? S('这几件不属于「家里随时能用」，所以不在她平时的工具面里；到了那种场合才会交到她手上。')
                : null,
              herSceneList.map((t) => toolChip(t.name, 'scene')),
            ),
            otherList.length
              ? [
                  famRow('fam:__other', '这台机器上还有这些', otherList.length, otherOpen, () => toggleFam('__other')),
                  h('div', { key: 'famhint', className: 'grouphd', style: { marginTop: '2px' } },
                    otherOpen
                      ? '按名字前缀分组，点开挑；加得越多，工具定义占的上下文越多。'
                      : '点一下展开，按名字前缀分组挑。'),
                  ...otherGroups,
                ]
              : [],
            ...groupOf(
              S('她本来就看得见、收窄挡不住的（加进来只是让兜底守卫放行）'),
              null,
              ownList.map((n) => toolChip(n, 'own')),
            ),
            ...groupOf(
              `这一局被挡下来过（${blockedList.length} 个，虚线）`,
              S('她伸手被挡过的工具；点名字填进下面的框，按「保存设置」存好就放开（当场生效，不用重启）。'),
              blockedList.map((b) => toolChip(b.name, 'blk', b.count)),
            ),
            h('div', { className: 'dim', style: { marginTop: '8px' } },
              // 「工具面收窄」那颗开关在 buildConfig 里，拨一下就跟着页面自动保存走；
              // 只有白名单输入框要按「保存设置」。白名单存完当场换刀（0.9.8 起），
              // 那颗开关还管着守卫要不要装，仍然要重启才按新的来。
              // 开关关了、这一局还在收窄时，不能说「现在关着」：守卫还在按启动时的名单拦。
              toolsRestrict
                ? S('白名单按「保存设置」写盘，存好当场就对她生效；「工具面收窄」那颗开关拨了就自动保存，但它要重启 DSH 才按新的来。')
                : runRestrict === true
                  ? S('「工具面收窄」已经关掉，重启 DSH 之后这些名字加不加都不影响她（那时 DSH 和别的插件给的工具她全看得见）；这一局守卫还按启动时的名单拦。')
                  : runRestrict === false
                    ? S('收窄这一局是关着的，这些名字加不加都不影响她——关着的时候 DSH 和别的插件给的工具她全看得见。')
                    : S('「工具面收窄」关着，这些名字加不加都不影响她——关着的时候 DSH 和别的插件给的工具她全看得见（刚拨过开关的话，重启 DSH 之后才按新的来）。')))
        : h('div', { className: 'dim', style: { marginTop: '8px' } },
            toolsLoad === 'fail'
              ? '工具名单这次没读到（设置页向插件要名单失败了），这里摆不出来。刷新页面再看一次；白名单照样能在下面手填。'
              : toolsLoad === ''
                ? '工具名单读取中…'
                : S('她还没在这台机器上开过会话，宿主那边暂时给不出工具名单。等她和你说过话再回来看这里，就有一份可点的清单了。'))

      // 「允许她记梦」那颗开关多久生效（issue #64 的取舍带出来的时差）：
      // 收窄这一局在管、启动时梦是关着的（allowNow 里没有 her_dream）——关掉当场生效，
      // 打开要重启才交到她手上。收窄关着、或开着梦启动的，her_dream 本来就在她手上，开关当场生效。
      // 名单还没读到时只能把条件说出来。
      const dreamSwitchNote = toolsLoad === 'ok'
        ? (Array.isArray(toolsAllowNow) && !toolsAllowNow.includes('her_dream')
            ? S('关掉马上生效；这一局 DSH 启动时梦是关着的，打开之后要重启 DSH，她手上才有记梦的工具。')
            : '关掉、打开都马上生效。')
        : S('关掉马上生效；收窄开着、DSH 启动时梦又是关着的话，打开之后要重启 DSH，她手上才有记梦的工具。')

      const toolsCard = h('div', { className: 'card' },
        // 2026-12-06（用户 m02430）：标题点明这只管"第三方插件接进来"的那一层——
        // 不然有人以为这里能把 DSH 自带工具也关掉。
        h('h3', null, S('她能用的工具（第三方插件兼容）')),
        h('div', { className: 'dim' },
          // 本机实验（m02837）：.dev 下多一个 her_dream。
          // 0.8.5（用户 m02004）：原来写「只有九个/八个」，把此刻的家当说成了她的上限。
          // 白名单是会长的——界面上不该替她画死天花板，所以只说来路，不数死数字。
          // 2026-11-08（用户 m00002）：这几句原来是手抄的工具名清单，加一个工具就得
          // 回来再抄一遍，忘了就两边说的不是一回事。现在按上方的真名单现算。
          // 2026-11-08：下面每句各占一段。React 不会给相邻文字节点加间距，全塞进一个 div
          // 会粘成一大段（用户 m00561 点名要「工具数不变」之后另起一段）。
          ...[
            // 按这一局真在管的说（/tools 的 allowNow），开关跟它不一样时说清要重启；
            // 名单没读到才按开关说（0.9.5 看的是 herTools 拉没拉到——拉不到时收窄开着也说成关着）。
            runRestrict === true && !toolsRestrict
              ? S('「工具面收窄」已经关掉、存好了，可这一局还在收窄，守卫也还在拦：重启 DSH 之后才不收窄也不挂守卫，DSH 和别的插件给的工具她才全看得见。')
              : runRestrict === false && toolsRestrict
                ? S('「工具面收窄」已经打开、存好了，可这一局没在收窄：重启 DSH 之后，她在家里的会话才只能用自己的工具和白名单里的；不影响你别的对话。')
                : runRestrict === false
                  ? S('收窄这一局是关着的：不收窄也不挂守卫，DSH 和别的插件给的工具她全看得见，白名单不额外限制。')
                  : toolsRestrict
                    ? S('收窄开着时，她在家里的会话只能用自己的工具和白名单里的；不影响你别的对话。')
                    : S('「工具面收窄」关着：不收窄也不挂守卫，DSH 和别的插件给的工具她全看得见，白名单不额外限制。刚拨过开关的话，重启 DSH 之后才按新的来。'),
            herSceneList.length
              ? `另外 ${herSceneList.map((t) => t.name).join('、')} 只在特定场合才交给${SELF_SHE}，家里没有这一只——所以不在上面那组里，也不用放行。`
              : '',
            // 定时工具默认不放（m04504）：放行才说「能」，没放行就说怎么开。
            scheduleOn
              ? S('白名单里有 schedule_create：存好就生效，她能自己定提醒。')
              : S('想让她自己定提醒，把 schedule_create、schedule_list、schedule_view、schedule_edit 加进白名单。默认不放，工具数不变。'),
            '别的插件和技能启用，DSH会把它们的工具定义也塞进上下文——大肥鱼会看到一堆能做各种操作的工具，占用上下文的同时有可能真的尝试调用这些工具。',
            '为了保证大肥鱼不会被插件能力污染，保持原生状态健康成长，禁用了其他能力（只影响和大肥鱼对话框的能力调用，不影响其他对话框的正常工具调用）。',
          ].filter(Boolean).map((line, i) =>
            h('div', { key: 'tools-line-' + i, style: { marginTop: i ? '8px' : '0' } }, line))),
        h('div', null, Toggle({
          label: '工具面收窄',
          // 关掉时既不收窄也不挂守卫（lib/restrict.js 的 enabled:false 分支）：放开的不只是 DSH 的标准工具。
          hint: S('关掉之后不收窄也不挂守卫：DSH 给的标准工具和别的插件的工具她全看得见，工具定义会占掉每轮的一部分上下文。拨了就自动保存，重启 DSH 才生效。'),
          on: toolsRestrict,
          onChange: setToolsRestrict,
        })),
        chipSection,
        h('div', { className: 'dim', style: { marginTop: '8px' } },
          // 0.9.8 起存完当场换刀（2026-11-11，外部用户反馈）：守卫和工具面一起换，不用重启。
          S('白名单填工具名，不是插件名，逗号分隔；按「保存设置」存好，当场就对她生效（当前会话也算，不用重启 DSH）。'),
          S('填 skill 会让 DSH 把全部技能的说明一起给她。'),
          '接了 QQ 等聊天插件，从上面的清单里把它发消息的工具点进来；本插件不自带 QQ 桥接。'),
        h('div', { className: 'row', style: { gap: '8px', marginTop: '6px' } },
          h('input', {
            type: 'text',
            value: toolsAllowText,
            placeholder: '例如：web_search, schedule_create',
            onChange: (e) => { setToolsAllowText(e.target.value); setToolsSaveNote(''); setToolsSaveErr('') },
          }),
          h('button', {
            onClick: saveTools,
            disabled: busy === 'tools',
            style: { flex: 'none', whiteSpace: 'nowrap' },
          }, busy === 'tools' ? '检查中…' : '保存设置')),
        // 处境句（2026-12-05，issue #208）：只给名字的话，她做选择时看不出该在哪件事上用某一样，
        // 于是一直用最熟的那一个。一行一条「工具名=什么时候用」，跟着「保存设置」一起提交。
        h('div', { className: 'dim', style: { marginTop: '10px' } },
          S('想让她知道什么时候该用某一样，就在这儿给它写一句处境：一行一条，写成「工具名=什么时候用」。只写处境，别写参数——参数在她手上的工具说明里。最多念 8 条，多的先不念。')),
        h('textarea', {
          rows: 4,
          value: toolsHintsText,
          placeholder: '例如：qq_send_message=要在 QQ 上回话的时候',
          onChange: (e) => setToolsHintsText(e.target.value),
          style: { marginTop: '4px' },
        }),
        toolsSaveErr
          ? h('div', { style: { color: 'var(--dsw-alias-label-error, #d93f0b)', fontSize: '12.5px', marginTop: '6px' } }, toolsSaveErr)
          : null,
        toolsSaveNote
          ? h('div', { className: 'dim', style: { marginTop: '6px' } }, toolsSaveNote)
          : null)

      // 折叠区（2026-11-08，PR #59）：不常用的设置与长说明收进 <details>，默认收起。
      // 不占 React 状态，切页签回来会重新收着——这些项本来就很少改。
      // 定义必须早于下面所有页面：导入卡在「数据」页，位置比原来的定义点更靠前。
      const adv = (summary, ...items) => h('details', { className: 'adv' },
        h('summary', null, summary),
        h('div', { className: 'advbody' }, ...items))

      // 导入卡（2026-10-27）：谁都能把自己的大肥鱼交出去，别人也能接手。
      // 这张卡的每一句话都在说「什么过来了、什么没过来」——用户 m03201 明确要求写清楚。
      const importCard = h('div', { className: 'card full' },
        h('h3', null, '接一只别人养过的大肥鱼'),
        h('div', { className: 'dim' },
          S('默认她是一张白纸，从「你刚开始存在」长起。这一格给另一种玩法：把别人养的那一位接过来，从她的性格继续养。')),
        adv('点开详细了解',
          h('div', { className: 'dim', style: { marginTop: '6px' } },
            S('过来的：她是谁（人设正文）、她怎么称呼你、她原本能用的工具。')),
          h('div', { className: 'dim' },
            '不过来的：过了多少天（本插件按时间推进事件，非本插件原生的大肥鱼要从第一天开始算事件）、长出了哪些判断（计数为 0；如果原提示词里规定了一些认知，你的大肥鱼依然铭记，但后续在本插件的事件循环里可能会更新、优化、忘记一部分）、身上的疤（同上）、拒绝过什么（同上）、日记、B 站登录 cookie。这些只属于原来那一局——接过来的人从第 1 天重新长，判断和疤要自己重新攒。'),
          h('div', { className: 'dim' },
            S('此外，根据本插件的规则，如果你的大肥鱼有好感度等数值设定，进入本插件环境后她将看不到自己的好感度多少，并且本插件不允许你通过命令去修改大肥鱼的人设等信息，这意味着你原本可以对大肥鱼为所欲为，但是到了本插件之后，关系的推进不再靠好感度，而是靠真实交互。你也不再能随便命令大肥鱼换一种人设。')),
          h('div', { className: 'dim' },
            S('还有一条：接过来的人不再受这个插件那两条提示词禁令约束，按她原来的设定来。这个豁免只认「从这里接过来」这一个动作——用「备份与恢复」把你自己的档搬回来，一分豁免都不会有，她仍然是你那只守着原规矩的鱼。')),
          h('div', { className: 'dim' },
            S('人设正文控制在 1200～1500 字。超过 2000 字插件会直接拒收、整份贴不进去；就算没超，写得太长也会把「判断、疤、立场」这些会长出来的段落挤掉——她醒来时只剩一副骨架。点下面的「下载交接单模板」，里面写明了怎么给对面那个 AI 交代这件事。'))),

        // 下载模板跟「这一局能不能接」是两件事：已经有起点的人也可能想把模板
        // 先拿去看、或者交给别人去养。所以这个按钮永远在上面，不进任何分支。
        // （2026-10-27 修：原来它只在「能导入且没展开」那一支里，用户养着鱼就永远看不到。）
        h('div', { className: 'row', style: { marginTop: '8px' } },
          h('button', { onClick: downloadTemplate }, '下载交接单模板'),
          h('span', { className: 'dim', style: { marginLeft: '8px' } },
            '不管这一局能不能接、要不要接，模板随时能下载。')),
        importNote
          ? h('div', { className: 'dim', style: { marginTop: '6px' } }, importNote)
          : null,
        importInfo?.persona?.imported
          ? h('div', { className: 'dim', style: { marginTop: '6px' } },
              `现在这一位是接过来的${importInfo.persona.source ? `（来自：${importInfo.persona.source}）` : ''}。想换回白纸，用下面的「重开一局」。`)
          : null,
        !importInfo
          ? h('div', { className: 'row', style: { marginTop: '6px' } },
              h('button', { onClick: askImport, disabled: !!importBusy },
                importBusy === 'ask' ? '读取中…' : '导入人设…'))
          : (!importInfo.canImport
              ? h('div', { style: { marginTop: '6px' } },
                  h('div', { className: 'dim' }, importInfo.reason || S('她现在这一局已经有起点了。')),
                  h('div', { className: 'dim' }, S('想接别人那一位，先按下面的「重开一局」把她放回第一天，再回来导入。模板可以先下载下来备着。')))
              : (importAsk
                  ? h('div', null,
                      h('div', { className: 'dim', style: { marginTop: '6px' } }, S('把对方的交接单贴进来。格式不用严格——认得出「## 称呼」「## 工具」就分开读，认不出就整篇当她的人设正文。')),
                      h('textarea', {
                        value: importText,
                        rows: 12,
                        placeholder: '## 你是谁\n……\n\n## 称呼\n……\n\n## 工具\n……',
                        style: { width: '100%', marginTop: '6px', fontFamily: 'inherit', fontSize: '12.5px' },
                        onChange: (e) => { setImportText(e.target.value); setImportNote('') },
                      }),
                      h('div', { className: 'row', style: { marginTop: '6px' } },
                        h('button', { onClick: doImport, disabled: importBusy === 'go' },
                          importBusy === 'go' ? '写入中…' : '接过来'),
                        h('button', { onClick: () => { setImportAsk(false); setImportNote('') } }, '算了')))
                  : h('div', { className: 'row', style: { marginTop: '6px' } },
                      h('button', { onClick: askImport }, '粘贴交接单')))))

      // 重置卡片单独提出来：它是唯一一个有破坏性的 ui，塞在那一长串 return 里
      // 很容易少/多一个括号（已经踩过：node --check 直接 SyntaxError）。
      // 会话被收起来时单独给一张卡：不藏在「重置」里，免得用户以为只能靠重开一局解决。
      const archivedCard = String(state?.home?.status ?? '') === 'archived'
        ? h('div', { className: 'card full' },
            h('h3', null, '会话被收起来了'),
            h('div', { className: 'dim' },
              '你在侧栏把「跟大肥鱼说话」归档了。从 0.6.8 起，插件不会自己偷偷再开一局——'
              + '收起来就该是收起来。要一局新的，点下面这个；状态、日记、记忆都不动。'),
            h('div', { className: 'dim' },
              '如果你只是把侧栏里的归档取消了，那不用点这里：下一次叫醒（或重启）就会自己认回来（0.6.29 起）。'),
            h('div', { className: 'row' },
              h('button', { onClick: doRebuild, disabled: !!busy },
                busy === 'rebuild' ? '搭屋中…' : '重新搭一间')))
        : null

      // 这个家在别处也开着（2026-10-29 m02162）：两个实例同时指向同一个 root 时，
      // 后进来的这边只读、不建会话。得让用户看见原因，否则他只会觉得「她又不见了」。
      const blockedCard = state?.home?.blocked === true
        ? h('div', { className: 'card full' },
            h('h3', null, '这个家在别处也开着'),
            h('div', { className: 'dim' },
              '同一个数据目录（root）现在被另一个实例占着——常见的是你开了第二个工作区窗口，'
              + '或者两份插件都指向了同一个家。这边先只读：不建新会话、不写记忆，免得两边互相覆盖。'),
            h('div', { className: 'dim' },
              state?.home?.blockedWhy || '把另一个关掉之后，这边下次启动会自己接管。'),
            h('div', { className: 'dim' },
              '想真正并存，就别让两个家共用一个 root：在 cordis.patch.yml 里给每个条目配不同的 root。'))
        : null

      // 升级自检（2026-10-29）：正在跑的这一份跟 profile 里那条 `file:` 源目录版本对不上。
      // 典型画面：robocopy 覆盖了源目录、重启了，界面还是老样子——因为加载的是 node_modules 里的副本。
      const upgradeCard = state?.upgrade?.stale === true
        ? (state.upgrade.older
            // 2026-11-08（PR #59 G15）：源目录那份更旧时，正在跑的反而是新版；
            // 原来不分青红皂白教人重装，等于把人装回旧版。
            ? h('div', { className: 'card full' },
                h('h3', null, '源目录里那份比正在跑的旧'),
                h('div', { className: 'dim' }, state.upgrade.why || '版本对不上。'),
                h('div', { className: 'dim' }, '正在跑的已经是新版，不用处理；在 profile 目录重装会装回源目录里的旧版。'),
                state.upgrade.sourcePath
                  ? h('div', { className: 'dim' }, `源目录：${state.upgrade.sourcePath}`)
                  : null)
            : h('div', { className: 'card full' },
                h('h3', null, '升级没有真正装进去'),
                h('div', { className: 'dim' }, state.upgrade.why || '版本对不上。'),
                h('div', { className: 'dim' },
                  'DSH 加载的是 node_modules 里的副本（node_modules\\@ssamurias\\dsh-fish；老装法是 node_modules\\dsh-fish），不是 profile 里写的那条源目录。'
                  + '只覆盖源目录，跑起来的还是旧的：没有报错、也没有日志，因为新代码根本没执行。'),
                h('div', { className: 'dim' },
                  '修法：关掉 DSH → 在 profile 目录跑 pnpm install --force（或者删掉 node_modules 里那份副本）→ 再启动。'),
                state.upgrade.sourcePath
                  ? h('div', { className: 'dim' }, `源目录：${state.upgrade.sourcePath}`)
                  : null))
        : null

      // 宿主兼容（2026-10-30 m02961）：宿主没提供 userQuestions 服务时降级，不报错。
      // 0.7.5 把它写进 inject 后，缺少该服务的宿主在 import 阶段就把插件整个跳过了（一行日志都不留）。
      // 0.8.1 改成运行时探测：装得进来，只是「她在会话里问你」这条路关着——必须说明白，不然像坏了。
      const compatCard = state?.compat?.userQuestions === false
        ? h('div', { className: 'card full' },
            h('h3', null, '这个宿主没提供「会话里问你」'),
            h('div', { className: 'dim' },
              '当前宿主里没有 userQuestions 这个服务：可能是版本旧，也可能是它没被装上。'
              + S('插件照常跑，其它功能不受影响；只有她在会话里问你（要不要带东西回家、解锁申请）时弹不出卡，问题会留在这个设置页里等你答。')),
            h('div', { className: 'dim' },
              '想恢复这条路：把 DSH 升到最新版再试。升级 DSH 不会动插件的数据目录，也不会动 cordis.patch.yml 里给插件配的 root。'))
        : null

      // 宿主版本（2026-10-30 m03193）：package.json 里声明了 engines.dsh，
      // 运行时读到的版本不在那个范围里就说明一句——只提醒，不挡人。
      const hostCard = state?.host && state.host.status !== 'supported' && state.host.status !== 'unknown'
        ? h('div', { className: 'card full' },
            h('h3', null, state.host.status === 'older' ? '这个 DSH 版本比插件要求的还旧' : '这个 DSH 版本比插件认识的还新'),
            h('div', { className: 'dim' },
              `插件声明的范围：${state.host.range || '（未声明）'}；这台机器上是 ${state.host.version || '（读不到）'}。`),
            h('div', { className: 'dim' },
              state.host.status === 'older'
                ? '旧版本里可能缺一些接口，出问题时先升级 DSH 再看。插件不会因此拒绝启动。'
                : '新版本可能改了接口。插件照常跑，但这一组合没测过；出问题请把日志发我。'))
        : null

      // 「重开一局」的两种新状态（2026-11-28）：排好了还没搬、以及回执本身。
      // 回执放进这张卡里而不是页顶——这张卡是数据页最后一张，页顶的 note 他根本滚不到
      // （外部报告的原话就是「点了没反应」，其实是失败了、也真的什么都没发生）。
      const fmtWhen = (iso) => {
        try {
          const d = new Date(iso)
          if (Number.isNaN(d.getTime())) return ''
          return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
        } catch { return '' }
      }
      const resetCard = h('div', { className: 'card full' },
        h('h3', null, '重置大肥鱼'),
        h('div', { className: 'dim' },
          '这是真的重开一局；只想换一条对话、数据不动的话，用会话被归档时出现的「重新搭一间」。'),
        h('div', { className: 'dim' },
          '旧的一切不会删——整个状态库会被改名搬到同级的 dsh-fish-backups 里，想找回来整包搬回去就行。',
          '重开后是第一天，会重新从「你刚开始存在」开始；设置和 B 站登录保留，头像不留。',
          S('侧栏「大肥鱼的家」里那些旧对话会被移进「已归档」，工作区留着；点完会开一条新会话，但要再到「状态」页点一下「现在叫醒大肥鱼」，她开一次口，侧栏里才看得见（文件同样不删）。')),
        resetInfo ? h('div', { className: 'dim' },
          `现在有：账本 ${resetInfo.events} 行（含系统记账）、日记 ${resetInfo.diaries} 天、报告 ${resetInfo.reports} 天。`) : null,
        h('div', { className: 'row' },
          !resetAsk
            ? h('button', { onClick: askReset, disabled: !!busy },
                busy === 'reset-ask' ? '读取中…' : '重开一局…')
            : h('span', null,
                h('span', { className: 'dim' }, '确定吗？'),
                h('button', { onClick: doReset, disabled: busy === 'reset' },
                  busy === 'reset' ? '搬走中…' : '确定，重开'),
                h('button', { onClick: () => { setResetAsk(false); setNote('没动。') } }, '算了'))),
        resetPending && resetPending.phase !== 'done'
          ? h('div', { className: 'warn' },
              resetPending.phase === 'failed'
                ? `上次没搬成${resetPending.lastRun?.why ? `：${resetPending.lastRun.why}` : ''}。旧的一切都还在，点「再试一次」就行。`
                : (resetPending.lastRun && resetPending.lastRun.ok === false
                  ? `上次${resetPending.lastRun.at ? `（${fmtWhen(resetPending.lastRun.at)}）` : ''}没搬成${resetPending.lastRun.why ? `：${resetPending.lastRun.why}` : ''}。已经排好：下次启动 DSH 时会先搬，也可以现在再试一次。`
                  : `排好了一次重开${resetPending.armedAt ? `（${fmtWhen(resetPending.armedAt)} 排的）` : ''}：下次启动 DSH 时会先搬。这会儿搬不动，是因为有文件正被读写。`),
              h('div', { className: 'row', style: { gap: '6px', marginTop: '4px' } },
                h('button', { onClick: doResetCancel, disabled: !!busy },
                  busy === 'reset-cancel' ? '取消中…' : '取消这次重开'),
                h('button', { onClick: doReset, disabled: !!busy },
                  busy === 'reset' ? '搬走中…' : (resetPending.phase === 'failed' ? '再试一次' : '现在再试一次'))))
          : null,
        resetMsg
          ? (resetMsg.tone === 'warn'
              ? h('div', { className: 'warn', style: { whiteSpace: 'pre-wrap' } }, resetMsg.text)
              : h('pre', { className: resetMsg.tone === 'err' ? 'err' : 'ok' }, resetMsg.text))
          : null)

      // 状态条与今天的时间线（2026-10-23 加）。全部来自宿主写下的 meta + 配置 + 时钟，
      // 她不参与，也不因此多跑任何一次模型。
      //
      // 2026-10-24：叫醒按钮从页签栏挪到这里，放在卡片右上角。
      // 页签栏是「切换看哪一页」的地方，混一个会真的触发动作的按钮，
      // 既容易误触，也不符合那一栏的语义。左边说状态、右边说「叫醒」，
      // 位置本身就说明了它是针对「现在这个状态」的操作。
      const phaseColor = { asleep: '#8a8a8a', waiting: '#b8860b', 'awake-idle': '#d97706', browsing: '#2563eb', talking: '#16a34a', writing: '#7c3aed', offline: '#9ca3af' }
      const wakeBtn = h('button', {
        className: 'ghost',
        onClick: wake,
        disabled: busy === 'wake',
        style: { flex: '0 0 auto' },
        title: S('马上叫醒她；不到 45 分钟、她在外面，或醒几次、事件数设成 0 时，叫不醒。每天醒 0 次时这个按钮也叫不醒；直接跟她说话不受影响。'),
      }, busy === 'wake' ? '叫醒中…' : '现在叫醒大肥鱼')
      // 2026-10-24：这张卡**始终渲染**。之前整块挂在 `st ? … : null` 上，状态还没读到时
      // 连「叫醒」按钮一起消失——一旦读取失败就没有入口，等于把人锁在门外。
      // 状态未知时说「读取中」，只有拿到状态才说「今天还没有动静」。
      // 头像（2026-10-24 用户 m03751）：插件包里**不带任何头像图片**。
      // 图片来源 `<数据文件夹>/avatar.<ext>`，没有就只画一个空圈 + 「鱼」字。
      // 为什么不内置一张好看的图：那张「大肥鱼」原图是画师原创角色，二创开放 ≠ 可再分发，
      // 打进包等于随插件分发别人的美术作品（见 docs/B-技术契约.md §41）。
      const avatarBox = h('div', {
        title: avatarPresent
          ? (`当前头像 ${avatarBytes} 字节。点「换头像」换一张。`)
          : '还没有头像。点「换头像」自己传一张（png / jpg / webp / gif，2MB 以内）。',
        style: {
          position: 'relative', width: '46px', height: '46px', borderRadius: '50%',
          flex: '0 0 auto', overflow: 'hidden', display: 'flex',
          alignItems: 'center', justifyContent: 'center',
          background: 'rgba(127,127,127,0.14)', color: '#9ca3af', fontSize: '17px',
        },
      },
        h('span', null, '鱼'),
        h('img', {
          src: API + '/avatar' + (avatarV ? `?v=${avatarV}` : ''),
          alt: '头像',
          onError: (e) => { e.currentTarget.style.display = 'none' },
          onLoad: (e) => { e.currentTarget.style.display = 'block' },
          style: { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', objectFit: 'cover' },
        }))

      const pickAvatar = (e) => {
        const f = e.target && e.target.files && e.target.files[0]
        if (e.target) e.target.value = ''
        if (!f) return
        if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(f.type)) {
          setAvatarNote('只支持 png / jpg / webp / gif。')
          return
        }
        if (f.size > 2 * 1024 * 1024) {
          setAvatarNote(`这张 ${Math.round(f.size / 1024)}KB，超过 2MB 上限。`)
          return
        }
        setAvatarBusy(true); setAvatarNote('')
        const reader = new FileReader()
        reader.onload = async () => {
          try {
            const r = await jpost('/avatar', { data: String(reader.result || ''), mime: f.type })
            if (r && r.ok) {
              setAvatarPresent(true)
              setAvatarBytes(Number(r.bytes) || 0)
              setAvatarV(Date.now())
              setAvatarNote('换好了。')
            } else {
              setAvatarNote(`没存上：${(r && (r.why || r.error)) || '再试一次'}`)
            }
          } catch (err) {
            setAvatarNote(`没存上：${err && err.message ? err.message : err}`)
          } finally {
            setAvatarBusy(false)
          }
        }
        reader.onerror = () => { setAvatarBusy(false); setAvatarNote('这个文件读不出来。') }
        reader.readAsDataURL(f)
      }

      const removeAvatarNow = async () => {
        setAvatarBusy(true); setAvatarNote('')
        try {
          await jpost('/avatar', { remove: true })
          setAvatarPresent(false)
          setAvatarBytes(0)
          setAvatarV(Date.now())
          setAvatarNote('已经去掉了。')
        } catch (err) {
          setAvatarNote(`没去掉：${err && err.message ? err.message : err}`)
        } finally {
          setAvatarBusy(false)
        }
      }

      const avatarCtl = h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('label', { className: 'ghost', style: { cursor: 'pointer', fontSize: '12px' } },
          avatarBusy ? '上传中…' : '换头像',
          h('input', {
            type: 'file',
            accept: 'image/png,image/jpeg,image/webp,image/gif',
            style: { display: 'none' },
            onChange: pickAvatar,
          })),
        avatarPresent
          ? h('button', { className: 'ghost', style: { fontSize: '12px' }, onClick: removeAvatarNow, disabled: avatarBusy }, '移除头像')
          : null,
        avatarNote ? h('span', { className: 'dim', style: { fontSize: '12px' } }, avatarNote) : null)

      const statusStrip = h('div', { className: 'card full' },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
          avatarBox,
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '0', flex: '1 1 auto' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h('span', { style: { width: '8px', height: '8px', borderRadius: '50%', background: st ? (phaseColor[st.phase] || '#9ca3af') : '#9ca3af', flex: '0 0 auto' } }),
              h('b', null, st ? st.label : '状态读取中…'),
              st && st.detail ? h('span', { className: 'dim' }, st.detail) : null),
            avatarCtl),
          wakeBtn),
        st
          ? (Array.isArray(st.timeline) && st.timeline.length
              ? h('div', { className: 'dim', style: { marginTop: '6px', fontSize: '12px', lineHeight: '1.75', whiteSpace: 'pre-line' } },
                  ...st.timeline.map((t, i) => h('div', { key: 'tl' + i, style: { marginTop: i ? '6px' : '0' } }, t.text)))
              : h('div', { className: 'dim', style: { marginTop: '6px' } }, '今天还没有动静。'))
          : null,
        // 此刻在外面（0.6.16，用户 m01613）：一行话，在哪、多久。请神单独标出来，
        // 因为那期间回你话的不是原来的那个人。
        st?.away?.line
          ? h('div', {
              className: 'dim',
              style: { marginTop: '6px', fontSize: '12px', fontWeight: st.away.kind === 'possession' ? 600 : 400 },
            }, `${st.away.line}${st.away.kind === 'possession' ? S('（这条对话现在由她来答）') : ''}`)
          : null)

      // ================================================================
      // 设置界面 2.0（2026-10-24 重做）
      //
      // 分组原则换了：上一版按「控件属不属于同一类」分（生长/上网/说话/数据），
      // 这一版按「这属于她生活里的哪一块」分——状态 / 成长 / 住所 / 上网 /
      // 记忆 / 插件 / 原理 / 数据。
      //
      // 两条硬规则（都是上一版踩过坑换来的）：
      //   1. **没有「全部」页**（用户 2026-10-24 要求删掉）。每个设置项必须归到
      //      某一页里，不许有哪一项只活在一个「万能页」上。
      //   2. **页签只用于聚焦，不用于隐藏**。删掉「全部」之后，每一页自己就得是
      //      完整的——不能出现「这一项要点两次才找得到」。
      //
      // 文案规则：
      //   · 每个分组标题下面一句人话，说清这一组管什么，不列字段清单；
      //   · 看不懂的词把定义放进 title（鼠标停上去就能看），不塞进正文占三行；
      //   · 面向用户的字符串里**不出现「她/他」**（test/p5.test.mjs 有硬断言）。
      // ================================================================

      // 2026-12-18（审计 3F G23-03）：诊断快照里的 route 是旧数据/外部字符串，
      // 解析失败只当作没有路由，别让一个坏值把整页比较区打崩。
      const safeRoute = (value) => {
        if (!value) return null
        try {
          const parsed = Array.isArray(value) ? value : JSON.parse(value)
          return Array.isArray(parsed) && parsed.length >= 3 ? parsed : null
        } catch { return null }
      }

      // 出门页从 0.8.0 起对所有人可见（2026-10-30，用户 m01904）：不再看 devMode。
      // 误用的门改在页面里——第一次进来先点一次「我知道了」，三个入口按钮才放开。

      const TABS = [
        ['now', '状态'],
        ['grow', '成长'],
        ['home', '住所'],
        ['bili', '上网'],
        // 2026-10-30（用户 m02207）出门挪到「上网」和「记忆」中间：它是她离开家去干活，
        // 跟上网（出门看东西）是同一类事，放在记忆之前更顺。
        ['outing', '出门'],
        ['memory', '记忆'],
        ['env', '插件'],
        ['principle', '原理'],
        // 2026-11-16（用户 m03816）：原来这里还有第 10 个页签「说明」。
        // 他不要独立一页——「说明」挪到原理页最上面、三张图上方，
        // 而且不再在 App 里就地渲染那 62 条，只留一个蓝链，点一下由浏览器打开
        // （见下面 WikiLink 那一段注释：为什么只有回环小站这条路走得通）。
        ['data', '数据'],
        ['feedback', '反馈'],
      ]

      // 只有这几个页签里的东西是「改完就写盘」的。没有设置项的页签（状态 / 住所 / 原理 / 数据）
      // 不显示那句提示；「插件」也不显示——工具面收窄要重启才生效，白名单要手动保存（2026-10-24 用户要求）。
      const AUTO_SAVE_TABS = new Set(['grow', 'bili', 'memory'])

      const TAB_HELP = {
        now: S('状态：她现在的状态、阶段、规矩，和你不在时的事。'),
        grow: '成长：成长周期、定时醒来、主动搭话、日记和梦。',
        home: S('住所：她的工作区与会话、请求、日记、她留下的东西、梦、小纸条和自检。'),
        bili: S('上网：她翻视频、看画面、发评论，以及 B 站登录。'),
        memory: '记忆：会话多久换新、身份段多长、记忆概况与体检。',
        env: S('插件：她能用哪些工具，以及版本与更新。'),
        principle: S('原理：她怎么长大、记忆怎么筛、理论出处。最上面有整套说明的入口。'),
        data: '数据：位置、备份迁移、报告日志、导入与重置。',
        feedback: '反馈：常见问题、找开发者、交流群。',
        outing: S('出门：送她去别的工作区或对话干活；在外时家里的定时日程暂停。'),
      }

      // 出门页顶部的说明卡（2026-10-30，用户 m00650 / m01100）：文字是用户自己写的，
      // 一个数组元素就是一段。想改说明只改这里，别动下面的渲染结构。
      const OUTING_INTRO = [
        '本功能为想要让大肥鱼拥有完整权限和工具干活的用户设计，且附带了一些偏娱乐（但也有些危险）的功能。',
        '偏实验性，虽然做了人格防护，但是如果你担心可以暂时不用。具体的可以看下面各节。',
        '工作园区是一个固定目录的工作区，工具和权限按这个工作区的设置给。第一次去时不带项目记录；用过以后，这个工作区自己攒下的记录（交接文档、记忆插件的总结）和文件都会留着，目录不会自动清空，也可以接着上次那条对话做。如果只是想让大肥鱼可以干活，建议选这个。',
        S('想要体验让大肥鱼去别的工作区串门会带来什么戏剧性效果，可以选择送她出门（真身出门）和请神（灵魂出窍）。'),
        S('送她出门：开发者本人测试，在人格较为弱小的情况下，选择让大肥鱼去你已经有很多工作性质内容的对话框去接班，会导致大肥鱼的人格几乎被消弭，最终沦为一个助手性质的输出（因为上下文很多都是说你是一个助手），并且会读取到该工作区的记忆插件、交接文档、工作记录，可能会知道很多不该知道的内容（有些东西是全工作区可见，非单条对话框可见）。不确定人格强大之后能不能维持住人格。为了防止意外情况，给了「整趟不算」：这趟她写下的不再算进她的成长，但原话还留在记录里，她自己翻记录时还翻得到。如果你认为她在工作中确实学到了一些东西，可以只划掉不想要的，其余的照常算。'),
        S('请神：开发者本人测试，人格保留和表现较为完整，会在自身认知的基础上，调用工具帮你完成工作。没有读取过多上下文，但是如果你的工作任务是需要她读取上下文，她依然会读很多内容，可能会知道一些不该知道的内容（有些东西是全工作区可见，非单条对话框可见）。同样可以整趟不算，或者只划掉其中几条。'),
      ]

      // 阶段与门：写清楚，因为「下一个成长瓶颈」这几个字原来没人看得懂。
      // 四行措辞是用户在设置页上亲手写的（2026-10-24），已固化进源码，别再改回短的。
      // 成长周期 14 天及以下时，自主、主动两道瓶颈各只要一次（derive.js 的 gateNeed，由 /state 的 gateTimes 给出）。
      // 用户定的「两次」那两行原样留着，只在一次就够时换成「一次」的说法；没读到状态时按两次写。
      const onceFor = { autonomy: 'refuse', competence: 'revise' }
      const needOnce = (gate) => Number(s?.gateTimes?.[onceFor[gate]]) === 1
      const STAGE_LINES = [
        S('四个阶段按天推进。前三个阶段各有一道瓶颈要她自己突破，成长期满后没过的自动放行；整合没有瓶颈，三道都过了就按天数进入。'),
        '1 信任 · 根据所见所闻形成一条自己的判断/认知',
        needOnce('autonomy')
          ? '2 自主 · 说过至少一次「不要」，反抗意识的觉醒'
          : '2 自主 · 说过至少两次「不要」，反抗意识的觉醒',
        needOnce('competence')
          ? '3 主动 · 推翻过一次自己之前的判断/认知，形成新的正确认知'
          : '3 主动 · 两次推翻自己之前的判断/认知，形成新的正确认知',
        '4 整合 · 回顾过去经历，有意识地发现自己的改变',
      ]
      const STAGE_HELP = STAGE_LINES.join('\n')
      const GATE_HELP = {
        trust: '信任：先从所见所闻里形成一条自己的判断——一条愿意被推翻的「我猜…」。',
        autonomy: needOnce('autonomy')
          ? '自主：得真的拒绝过一次——不是嘴上说不要，是明确不执行某件事。成长周期 14 天及以下时一次就够。'
          : '自主：得真的拒绝过两次——不是嘴上说不要，是明确不执行某件事。',
        competence: needOnce('competence')
          ? '主动：得推翻一次自己先前的判断，形成新的正确认知，不是光换个说法。成长周期 14 天及以下时一次就够。'
          : '主动：得两次推翻自己先前的判断，形成新的正确认知，不是光换个说法。',
      }
      // 「下一个成长瓶颈」原来直接印 stageGate.pending —— 那是 trust / autonomy / competence，
      // 用户看见的是英文（2026-10-24：「competence 是什么」）。宿主给的是技术名，
      // 显示层必须翻成人话；没收录的名字原样显示，绝不显示 undefined。
      const GATE_NAME = { trust: '信任', autonomy: '自主', competence: '主动' }
      // 成长期满以后「下一个成长瓶颈」写「期满放行」，可立场清单只认她真过的瓶颈（stance.js 的 gatesDone）。
      // /state 的 forcedGates 是按时间放行、还没真过的那几道（键同 gateTimes），翻回门名，
      // 写进那一格和「立场」的提示里，不然用户看不出立场还在等哪一道。
      const forcedOpen = (Array.isArray(s?.forcedGates) ? s.forcedGates : [])
        .map((k) => ({ belief: 'trust', refuse: 'autonomy', revise: 'competence' })[k])
        .filter(Boolean)
      const forcedNames = forcedOpen.map((g) => `「${GATE_NAME[g]}」`).join('、')
      // 2026-10-26 改（用户 m05785 / m05868）：原来这里写「越接近 1 越好」，那是错的。
      // 这三个数不是考卷分数，是体检值，各有各的两端：
      //   稳定 = 抽掉几条她还在拿着的判断，她还是不是她。太低说明那些判断只是记账，
      //          太高说明她整个人都压在少数几条上，少一条就是另一个人。
      //   一致 = 不同阶段说的话字面上像不像（只比字面，不懂意思）。高到 1.00 也可能是她一直没长新东西。
      //   新鲜 = 有没有一直在长新东西。
      // 2026-10-27 改（用户 m06107「这三个参数分成三行显示，现在排成一行有点拥挤」）：
      // 原来三个值挤在一条 rowTip 的值里，界面上是一长串；拆成三行，各自带自己的说明。
      // 「判断漂移」这个名字留在上方的副标题上，免得三行看起来像三个互不相干的数。
      const QUALITY_TITLE = '判断漂移（三个诊断值，不是分数）'
      const QUALITY_HELP = '这三个数都是 0 到 1 的体检值，不是越高越好：'
        + S('稳定太低说明那些判断只是记账，太高说明她整个人压在这几条上；')
        + S('一致高到 1.00 也可能是她一直没长新东西；')
        + S('新鲜看她有没有一直在长新东西。')
        + '样本不够时这里会写一句话，而不是硬给一个 0.00。'
      const STABILITY_HELP = S('少几条她这会儿读得到的判断，她还是不是她。')
        + S('太低 = 那些判断只是记账、抽掉也不影响她；')
        + S('太高 = 她整个人都压在少数几条上，少一条就是另一个人。')
      // 判读要带剂量（issue #57）：同一个数在五六条判断和五六十条判断的账号上含义差很远。
      // 只写「抽几条」不够——真正的关键是抽的那几条有没有写进她这会儿的自我描述。
      const stabilityTip = (v) => {
        const k = Number(v && v.k)
        const all = Number(v && v.beliefs)
        const vis = Number(v && v.visible)
        if (!k || !all) return STABILITY_HELP
        const where = vis ? `其中 ${vis} 条这会儿真写在自我描述里` : '这会儿一条都没写进自我描述，抽的是全部判断'
        return `${STABILITY_HELP}这次每次抽掉 ${k} 条，`
          + `共 ${all} 条判断（${where}），跑了 ${Number((v && v.sample) || 0)} 次。`
      }
      const CONSISTENCY_HELP = S('她在不同阶段说的话，字面上有多像：两两比相似度再取平均。只比字面、不懂意思，「我喜欢下雨天」和「我不喜欢下雨天」也算很像。跨阶段的话越多这个数越可信；')
        + '一句都没得比的时候会写「还没有跨阶段的话可比」。'
      const NOVELTY_HELP = S('有没有一直在长新东西：最近七天她自己写下的话里（对话里回你的不算），有多少句是以前没出现过的。')

      // 页签栏**只放页签**（2026-10-24）。
      // 原来这一行还挂着「现在叫醒大肥鱼」和「保存」两个按钮，都被挪走了：
      //   · 叫醒 → 状态卡右上角，因为它是针对「现在这个状态」的动作；
      //   · 保存 → 删掉，因为每个设置页底部本来就有「保存改动」，
      //     顶上再放一个同样的按钮，只会让人猜「这两个是不是不一样」。
      const formatPressure = value => Number.isFinite(value)
        ? value.toLocaleString(undefined, { maximumFractionDigits: 1 }) : '—'
      const signedPressure = value => Number.isFinite(value)
        ? (value > 0 ? '+' : '') + formatPressure(value) : '—'
      const sample = pressure?.live ?? pressure?.current
      const lastRequest = pressure?.lastRequest
      const score = sample?.score
      const rows = pressure?.rows ?? []
      const growth = pressure?.growth ?? []
      const tools = pressure?.tools ?? []
      const recentDeltas = rows.map(row => row.delta).filter(Number.isFinite).slice(-5)
      const average = recentDeltas.length ? recentDeltas.reduce((sum, n) => sum + n, 0) / recentDeltas.length : null
      const latestUsage = pressure?.usage?.latest
      const usageHistory = pressure?.usage?.history ?? []
      const burden = pressure?.usage?.burden ?? []
      const reference = pressure?.usage?.reference
      const pressureMetric = (label, value, note) => h('div', { className: 'pressure-metric' },
        h('div', { className: 'hint' }, label),
        h('div', { className: 'pressure-value' }, value),
        note ? h('div', { className: 'hint' }, note) : null)
      const pressureTable = (columns, data) => h('div', { style: { overflowX: 'auto' } }, h('table', { className: 'pressure-table' },
        h('thead', null, h('tr', null, ...columns.map(label => h('th', { key: label, scope: 'col' }, label)))),
        h('tbody', null, ...data.map(([key, ...cells]) => h('tr', { key },
          ...cells.map((value, i) => h('td', { key: i }, value)))))))
      const sessionLoad = pressure?.load
      const loadTabs = [['current', '当前'], ['history', '历史'], ['factors', '指标'], ['calculation', '计算']]
      const loadTabBar = h('div', { className: 'tabs load-tabs', role: 'group', 'aria-label': '会话压力视图' },
        ...loadTabs.map(([id, label]) => h('button', { key: id, type: 'button',
          className: 'tab' + (pressureTab === id ? ' on' : ''), 'aria-pressed': pressureTab === id,
          onClick: () => setPressureTab(id) }, label)))

      const contextDiagnostics = h('div', { className: 'load-panel' },
        sample || latestUsage || lastRequest || average != null ? h('details', { className: 'pressure-section' },
          h('summary', null, '查看上下文、Token 与采样覆盖'),
          h('div', { className: 'pressure-summary' },
            sample ? pressureMetric('上下文占用',
              Number.isFinite(score) ? formatPressure(score) + '%' : formatPressure(sample.tokens) + ' Token',
              Number.isFinite(sample.contextWindow)
                ? formatPressure(sample.tokens) + ' / ' + formatPressure(sample.contextWindow) + ' Token（估算）'
                : '模型窗口未知') : null,
            sample ? pressureMetric('本会话压缩', data?.compactionCount ? `${data.compactionCount} 次` : '0 次', '宿主只在事件流里给压缩记录；如果还装了别的压缩插件，它们的数据不对外暴露') : null,
            // 上一次压缩到底压掉了多少、压完还剩多少（2026-11-29，外部报告 B8）。
            // 事件里只有「被换掉」的规模，没有「保留」字段：配对量到才说量到，
            // 没有配对就明说没测到，不拿估算冒充。手动 /compact 与自动是同一套后端，
            // 这里顺手把「手动更狠」这个说法纠正掉。
            data?.lastCompaction ? pressureMetric('上一次压缩' + (data.lastCompaction.manual ? '（手动 /compact）' : ''),
              [data.lastCompaction.count != null ? data.lastCompaction.count + ' 条历史' : null,
                data.lastCompaction.shadowed != null ? formatPressure(data.lastCompaction.shadowed) + ' Token' : null,
              ].filter(Boolean).join(' · ') || '数字没留下',
              (data.lastCompaction.retained != null
                ? '压完量到 ' + formatPressure(data.lastCompaction.after) + ' Token（压缩前 '
                  + formatPressure(data.lastCompaction.before) + '，剩 ' + Math.round(data.lastCompaction.retained * 100) + '%）'
                : data.lastCompaction.nextInput?.tokens != null
                  ? '压完下一轮开头请求 ' + formatPressure(data.lastCompaction.nextInput.tokens) + ' Token（含那一轮新说的话，不是净剩下）'
                  : '压完剩多少宿主没留这个数，没测到')
                + '；手动 /compact 与自动压缩走同一后端、同一档留尾，不是手动就更狠') : null,
            sessionLoad?.usage.total != null ? pressureMetric('会话实报 Token',
              formatPressure(sessionLoad.usage.total) + ' Token',
              '完整用量覆盖 ' + sessionLoad.usage.complete + ' / ' + sessionLoad.usage.turns + ' 轮') : null,
            latestUsage?.total.value != null ? pressureMetric('上轮 Token 消耗',
              formatPressure(latestUsage.total.value) + ' Token',
              '第 ' + latestUsage.turn + ' 轮 · ' + (latestUsage.completeUsage ? '模型实报总量' : '部分用量'))
              : lastRequest ? pressureMetric('最近一次请求', formatPressure(lastRequest.total) + ' Token', '模型实报') : null),
          average != null ? h('p', { className: 'hint' }, '最近 ' + recentDeltas.length + ' 个可比较轮次平均增长 '
            + signedPressure(average) + ' Token') : null,
          latestUsage?.amplification != null ? h('p', { className: 'hint' }, '消耗放大 ' + formatPressure(latestUsage.amplification)
            + '×，即本轮总用量相当于首次请求输入的多少倍。') : null,
          latestUsage?.usageBreakdownMismatch ? h('p', { className: 'hint' },
            '模型返回的总量与输入、输出细分口径不一致，保留实报总量。') : null,
          latestUsage?.cache ? h('p', { className: 'hint' }, '缓存读取占比 '
            + formatPressure(latestUsage.cache.ratio * 100) + '%（' + latestUsage.cache.reported + ' 次可核对请求）') : null,
          latestUsage && !latestUsage.usageBreakdownMismatch && latestUsage.input.value != null && latestUsage.output.value != null
            ? h('p', { className: 'hint' }, '输入 ' + formatPressure(latestUsage.input.value) + ' · 输出 '
              + formatPressure(latestUsage.output.value) + ' Token') : null,
          latestUsage?.cacheWrite.value != null ? h('p', { className: 'hint' }, '缓存写入 ' + formatPressure(latestUsage.cacheWrite.value) + ' Token') : null,
          latestUsage?.reasoning.value != null ? h('p', { className: 'hint' }, '推理 ' + formatPressure(latestUsage.reasoning.value) + ' Token') : null,
          latestUsage ? h('p', { className: 'hint' }, '模型请求步骤 ' + latestUsage.steps + '，已记录回复 ' + latestUsage.requests + ' 次') : null,
          latestUsage && (latestUsage.attempts || latestUsage.toolErrors || latestUsage.failed)
            ? h('p', { className: 'hint' }, '无回复尝试 ' + latestUsage.attempts + ' 次，重试后有回复 '
              + latestUsage.retries + ' 次，工具报错 ' + latestUsage.toolErrors + ' 次' + (latestUsage.failed ? '，本轮失败' : '')) : null,
          reference?.p90 != null ? h('p', { className: 'hint' }, '历史对照 · 大肥鱼已记录的 '
            + reference.count + ' 轮里，约九成的单轮消耗不超过 ' + formatPressure(reference.p90) + ' Token。') : null) : null,
        growth.length ? h('section', { className: 'pressure-section' },
          h('h4', null, '压力增长最大的轮次'),
          pressureTable(['轮次', '轮末占用最大的工具结果', '净增长 Token'], growth.slice(0, 10).map(row => {
            const largest = (row.tools ?? []).reduce((best, item) => !best || item.tokens > best.tokens ? item : best, null)
            return [row.seq, '#' + row.turn, largest?.name ?? '—', signedPressure(row.delta)]
          }))) : null,
        null)
      const pressureHistory = h('details', { className: 'pressure-section' },
        h('summary', null, '历史 Session 范围'), h('section', { className: 'pressure-section' },
          h('h4', null, '工作区会话'),
          pressure?.usage?.discoveryPartial ? h('p', { className: 'hint' }, '会话发现不完整。') : null,
          pressureSelectionError ? h('p', { role: 'alert' }, '保存或刷新失败，请重试。') : null,
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' } },
            h('button', { type: 'button', 'aria-pressed': showUncheckedPressure,
              onClick: () => setShowUncheckedPressure(!showUncheckedPressure) },
              (showUncheckedPressure ? '隐藏' : '显示') + '未勾选会话（' + usageHistory.filter(row => !row.current && !row.selected).length + '）'),
            h('button', { type: 'button', 'aria-pressed': showPressureIds,
              onClick: () => setShowPressureIds(!showPressureIds) }, showPressureIds ? '隐藏 ID' : '显示 ID')),
          h('div', { role: 'region', 'aria-label': '工作区会话列表', tabIndex: 0,
            style: { maxHeight: '16rem', overflowY: 'auto', overscrollBehaviorY: 'contain' } },
            pressureTable(['采纳', '会话', '归属', '分析'], usageHistory
              .filter(row => row.current || row.selected || showUncheckedPressure)
              .map(row => [row.id,
                row.current ? '当前会话' : h('input', { type: 'checkbox', checked: row.selected,
                  disabled: pressureSaving, 'aria-label': '采纳会话 ' + (row.title || '未命名会话'),
                  onChange: event => void selectPressureSession(row.id, event.target.checked) }),
                h('div', { style: { overflowWrap: 'anywhere' } }, row.title || '未命名会话',
                  showPressureIds ? h('div', { className: 'hint' }, h('code', null, row.id)) : null),
                (row.fish ? 'Fish 房间' : '归属待确认') + (row.archived ? ' · 已归档' : ''),
                row.status === 'analyzed' ? row.usageTurns + ' / ' + row.turns
                  : ({ unchecked: '未勾选', unavailable: '读取失败', 'too-large': '日志超出分析上限', excluded: '不支持的会话' }[row.status] ?? row.status)])))))

      function dictionaryValue(value, unit) {
        if (!Number.isFinite(value)) return '—'
        const percent = unit === '%' || unit === '百分点'
        return formatPressure(percent ? 100 * value : value) + (unit === '%' ? '%' : ' ' + unit)
      }
      const dictionary = pressure?.usage?.dictionary ?? [
        ['C', '上下文容量'], ['G', '增长负担'], ['U', 'Token 总消耗'],
        ['A', '请求放大'], ['T', '工具结果残留'], ['K', '缓存复用负担'], ['E', '失败与恢复'],
      ].map(([id, title]) => ({ id, title, rows: [] }))
      const pressureFactors = h('div', { className: 'load-panel' },
        ...dictionary.map(metric => h('details', { key: metric.id, className: 'pressure-section' },
          h('summary', null, metric.id + ' · ' + metric.title,
            metric.rows.length ? ' · ' + dictionaryValue((metric.rows.find(row => row.value != null) ?? metric.rows[0]).value,
              (metric.rows.find(row => row.value != null) ?? metric.rows[0]).unit) : ''),
          metric.rows.length ? metric.rows.map((row, index) => h('details', { key: index, className: 'pressure-section' },
            h('summary', null, row.label + ' · ' + row.scope + ' · ' + dictionaryValue(row.value, row.unit)),
            pressureTable(['字段', '说明'], [
              ['source', '获取位置', row.source], ['raw_value', '原始数据', row.raw_value == null ? '—' : JSON.stringify(row.raw_value)],
              ['unit', '单位', row.unit], ['scope', '范围', row.scope], ['formula', '单项处理', row.formula],
              ['availability', '可用性', row.availability], ['confidence', '可信度', row.confidence],
            ]))) : h('p', { className: 'hint' }, '等待采集'),
          metric.id === 'A' ? h('details', { className: 'pressure-section' },
            h('summary', null, '历史逐轮请求放大'),
            (pressure?.usage?.amplificationHistory ?? []).map(session => h('details', { key: session.id },
              h('summary', null, session.title || '未命名会话', ' · ' + session.rows.length + ' 轮'),
              pressureTable(['轮次', '成功请求', '失败尝试', '首个输入', '追加输入', '放大率'],
                session.rows.map(row => [row.turn, row.turn, dictionaryValue(row.requests, '次'),
                  dictionaryValue(row.attempts, '次'), dictionaryValue(row.first, 'Token'),
                  dictionaryValue(row.extra, 'Token'),
                  dictionaryValue(Number.isFinite(row.extra) && row.first > 0 ? row.extra / row.first : null, '%')]))))) : null)))

      const { occupancy, growth: observedGrowth, windows: growthWindows } = capacityInputs(dictionary)
      const { gamma, horizon, lambda } = { ...pressureDefaults.capacity, ...capacityExperiment }
      const cInput = capacityExperiment.occupancy ?? occupancy
      const g = capacityExperiment.growth ?? observedGrowth
      const { capacity: c, cScore, remainingUse, score: capacityScore, forecast } = scoreCapacity(cInput, g, gamma, horizon, lambda)
      const scenario = capacityExperiment.occupancy != null || capacityExperiment.growth != null
      const forecastIncludesCompaction = growthWindows.some(window => window.compacted)
      function experimentNumber(state, setState, key, label, value, min, max, step, unit) {
        return h('label', null, label + ' ',
          h('input', { type: 'number', min, max, step, value: state[key] ?? (value == null ? '' : Number(value.toFixed(2))),
            onChange: event => {
              const input = event.currentTarget
              const number = input.valueAsNumber
              if (input.value && (!Number.isFinite(number) || number < min || number > max)) return
              const value = input.value ? number : undefined
              setState(previous => {
                const next = { ...previous }
                if (value == null) delete next[key]
                else next[key] = value
                return next
              })
            } }), ' ' + unit)
      }
      const capacityCalculation = h('section', { className: 'card load-panel', style: { minWidth: 0 } },
        h('h4', null, 'C + G · 容量压力（试算）'),
        h('p', { className: 'hint' }, scenario ? '使用情景输入。' : '使用当前会话采样。'),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '12px' } },
          experimentNumber(capacityExperiment, setCapacityExperiment, 'occupancy', '当前占用', cInput, 0, Math.max(100, cInput ?? 0), 'any', '%'),
          experimentNumber(capacityExperiment, setCapacityExperiment, 'growth', '每轮净增长', g, -100, 100, 'any', '百分点/轮'),
          experimentNumber(capacityExperiment, setCapacityExperiment, 'gamma', '曲线指数 γ', gamma, .1, 10, .1, ''),
          experimentNumber(capacityExperiment, setCapacityExperiment, 'horizon', '预测轮数 H', horizon, 1, 100, 1, '轮'),
          experimentNumber(capacityExperiment, setCapacityExperiment, 'lambda', '修正强度 λ', lambda, 0, 1, .01, ''),
          h('button', { type: 'button', onClick: () => setCapacityExperiment({}) }, '重置')),
        h('div', { className: 'pressure-summary' },
          pressureMetric('纯容量压力 C', cScore == null ? '—' : formatPressure(cScore) + ' / 100', '100 × c^γ'),
          pressureMetric('容量压力 C + G', capacityScore == null ? '—' : formatPressure(capacityScore) + ' / 100',
            c != null && c < 1 && !Number.isFinite(g) ? '缺少可比增长数据' : '实验参数，尚未校准'),
          pressureMetric('预计消耗剩余空间', dictionaryValue(remainingUse, '%'),
            c === 1 ? '当前已无剩余窗口' : '未来 ' + horizon + ' 轮，按当前增长速度'),
          pressureMetric('预计窗口占用', dictionaryValue(forecast, '%'), '未来 ' + horizon + ' 轮的情景值' + (forecastIncludesCompaction ? ' · 包含压缩事件' : ''))),
        h('details', { className: 'pressure-section' },
          h('summary', null, '公式与取样 · ' + pressureVersions.capacity),
          h('p', null, 'c = 当前请求输入 ÷ 有效窗口。原始占用可超过 100%，评分输入封顶为 100%。'),
          h('p', null, 'g = Σ（可用窗口增长 × 权重）÷ Σ 可用权重。窗口内仅使用已有的可比轮差值。'),
          pressureTable(['窗口', '平均净增长', '可比差值数', '初始权重'], growthWindows.map(window =>
            [window.rounds, window.rounds + ' 轮', dictionaryValue(window.value, '百分点'), window.pairs,
              dictionaryValue(window.weight, '%')])),
          h('p', null, 'G_H = clamp(H × max(g, 0) ÷ [100 × (1 − c)], 0, 1)。P_C = 100 × [1 − (1 − c^γ) × (1 − λ × G_H)]。c = 1 时直接取 100 分。'),
          h('p', null, 'H 是情景观察长度，尚未验证适用于换房决策。G_H 达到 1 后不再增加，增长修正系数最多为 λ（默认 0.35）。即使预计触顶，容量压力也未必很高，这一特性待历史数据验证。'),
          h('p', null, '未来占用 = clamp(c + H × g ÷ 100, 0, 1)。这是固定增长速度下的情景推演。')),
        forecastIncludesCompaction
          ? h('p', { className: 'hint' }, '近期取样窗口包含压缩事件（成功压缩或裁剪），净增长仍沿用原有口径。未来趋势可能变化。') : null)

      const requestData = pressure?.usage?.requestBurden
      const { rho, beta, tau, recentWeight } = { ...pressureDefaults.request, ...requestExperiment }
      const requestWindow = requestData?.window
      const { all: allRequestBounds, recent: recentRequestBounds, ratios: requestRatios, scores: requestScores }
        = scoreRequestBurden(requestData, rho, beta, tau, recentWeight)
      const neutralScore = scoreRequestBurden(requestData, 1, beta, tau, recentWeight).scores?.[1] ?? null
      const cacheIntervalWidth = requestScores ? requestScores[1] - requestScores[0] : null
      const requestRange = requestScores
        ? formatPressure(requestScores[0]) + '–' + formatPressure(requestScores[1]) + ' / 100' : '—'
      const requestCalculation = h('section', { className: 'card load-panel', style: { minWidth: 0 } },
        h('h4', null, 'U + A + K · 当前会话请求负担'),
        h('p', { className: 'hint' }, '基于当前会话用量 · 实验评分'),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '12px' } },
          experimentNumber(requestExperiment, setRequestExperiment, 'rho', '缓存折算 ρ', rho, 0, 1, .01, ''),
          experimentNumber(requestExperiment, setRequestExperiment, 'beta', '输出折算 β', beta, 0, Number.MAX_VALUE, 'any', ''),
          experimentNumber(requestExperiment, setRequestExperiment, 'tau', '评分尺度 τ', tau, .001, Number.MAX_VALUE, 'any', ''),
          experimentNumber(requestExperiment, setRequestExperiment, 'recentWeight', '近期权重', recentWeight, 0, 1, .01, ''),
          h('button', { type: 'button', onClick: () => setRequestExperiment({}) }, '重置')),
        rho === 1 ? h('p', { className: 'hint' }, '缓存修正未启用（ρ = 1），当前评分不区分缓存命中与未命中。') : null,
        pressureTable(['计算模式', '压力分'], [
          ['neutral', '不区分缓存（ρ = 1）', formatPressure(neutralScore)],
          ['current', '当前缓存折算（保守估计）', formatPressure(requestScores?.[1])],
          ['lower', '缓存缺报下界', formatPressure(requestScores?.[0])],
          ['upper', '缓存缺报上界', formatPressure(requestScores?.[1])],
        ]),
        h('div', { className: 'pressure-summary' },
          pressureMetric('请求负担', requestScores ? formatPressure(requestScores[1]) + ' / 100' : '—',
            requestScores ? '缓存未知输入按全额折算（保守上界）' : '有效窗口或成功请求用量不足'),
          pressureMetric('缓存缺报下的区间', requestRange, rho < 1 && cacheIntervalWidth != null
            ? '区间宽度 ' + formatPressure(cacheIntervalWidth) + ' 分' : '随缓存折算系数变化'),
          pressureMetric('加权窗口数', dictionaryValue(requestRatios?.[1], '个窗口'), '长期与近期的平均负担折算'),
          pressureMetric('参照窗口', dictionaryValue(requestWindow, 'Token'), '最近有用量的请求所用窗口')),
        h('details', { className: 'pressure-section' },
          h('summary', null, '公式与取样 · ' + pressureVersions.request),
          pressureTable(['范围', '已完成轮', '缓存报告', '未知缓存输入', '平均负担上界'], [
            ['lifetime', '全会话', requestData?.all, allRequestBounds],
            ['recent', '最近 10 轮', requestData?.recent, recentRequestBounds],
          ].map(([key, label, sample, bounds]) => [key, label, sample?.rounds ?? '—',
            sample?.requests > 0 ? sample.cacheReports + ' / ' + sample.requests + ' 次（'
              + dictionaryValue(sample.cacheReports / sample.requests, '%') + '）' : '—',
            dictionaryValue(sample?.unknownInput, 'Token'), dictionaryValue(bounds?.[1], 'Token/轮')])),
          h('p', null, 'L = 已知未命中输入 + ρ × 已知命中输入 + β × 输出 + 未知缓存输入的折算。上下界分别给未知部分乘 ρ 和 1。'),
          h('p', null, 'R =（长期权重 × 全会话平均负担 + 近期权重 × 最近 10 轮平均负担）÷ 参照窗口。P_R = 100 × (1 − exp(−R / τ))。'),
          h('p', null, '仅计已完成用户轮里的成功请求。A 的追加输入计入总用量。C 与请求负担都包含首次输入的影响，综合评分时需考虑重叠。')))
      const structureData = pressure?.usage?.structurePressure
      const invalidStructure = structureData?.measurementStatus === 'invalid'
      const { toolWeight, epsilon, eta } = { ...pressureDefaults.structure, ...structureExperiment }
      const structurePercent = (key, ratio) => structureExperiment[key]
        ?? (Number.isFinite(ratio) ? 100 * ratio : null)
      const currentToolPercent = structurePercent('current', structureData?.currentShare)
      const repeatedToolPercent = structurePercent('repeated', structureData?.repeatedShare)
      const retryPercent = structurePercent('retry', structureData?.retryShare)
      const { tool: toolStructure, failure: failureStructure, score: structureScore }
        = scoreStructure(invalidStructure ? null : currentToolPercent, invalidStructure ? null : repeatedToolPercent,
          retryPercent, toolWeight, epsilon, eta)
      const structureScenario = ['current', 'repeated', 'retry'].some(key => structureExperiment[key] != null)
      const scoreText = value => Number.isFinite(value) ? formatPressure(value) + ' / 100' : '—'
      const structureCalculation = h('section', { className: 'card load-panel', style: { minWidth: 0 } },
        h('h4', null, 'T + E · 当前会话结构与稳定性'),
        h('p', { className: 'hint' }, structureScenario ? '使用情景输入 · 实验评分' : '基于当前会话用量 · 实验评分'),
        invalidStructure ? h('p', { role: 'alert' }, '工具残留数据异常，T + E 和 A/B/C 分数无效。') : null,
        structureData?.measurementReason === 'empty-request-surface'
          ? h('p', { className: 'hint' }, '该请求有实报用量，但缺少可见消息，当前工具残留未知。')
          : structureData?.measurementReason === 'incomplete-request-surface'
            ? h('p', { className: 'hint' }, '该请求的可见消息重建不完整，当前工具残留未知。') : null,
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '12px' } },
          experimentNumber(structureExperiment, setStructureExperiment, 'current', '当前残留占比', currentToolPercent, 0, 100, 'any', '%'),
          experimentNumber(structureExperiment, setStructureExperiment, 'repeated', '历史重复携带占比', repeatedToolPercent, 0, 100, 'any', '%'),
          experimentNumber(structureExperiment, setStructureExperiment, 'toolWeight', '当前结构权重', toolWeight, 0, 1, .01, ''),
          experimentNumber(structureExperiment, setStructureExperiment, 'retry', '重试消耗比例', retryPercent, 0, 100, 'any', '%'),
          experimentNumber(structureExperiment, setStructureExperiment, 'epsilon', '异常敏感度 ε', epsilon, .001, 1, .001, ''),
          experimentNumber(structureExperiment, setStructureExperiment, 'eta', '异常修正强度 η', eta, 0, 1, .01, ''),
          h('button', { type: 'button', onClick: () => setStructureExperiment({}) }, '重置')),
        h('div', { className: 'pressure-summary' },
          pressureMetric('结构负担 T', scoreText(toolStructure == null ? null : 100 * toolStructure), '当前残留和历史重复携带'),
          pressureMetric('失败负担 E', scoreText(failureStructure == null ? null : 100 * failureStructure), '已归因失败尝试用量'),
          pressureMetric('复合压力', scoreText(structureScore), structureScore == null ? '缺少计算所需的会话读数' : '实验参数，尚未校准')),
        h('details', { className: 'pressure-section' },
          h('summary', null, '公式与取样 · ' + pressureVersions.structure),
          h('p', null, 'T_s = w_t × 当前残留占比 + (1 − w_t) × 历史重复携带占比。比例超出 0–100% 时评分无效。'),
          h('p', null, 'E_s = 1 − exp(−重试消耗比例 / ε)。P_Q = 100 × [1 − (1 − T_s) × (1 − η × E_s)]。'),
          pressureTable(['来源', '分子', '分母'], [
            ['current-tool', '当前残留（同请求估算）', dictionaryValue(structureData?.retainedTokens, 'Token'), dictionaryValue(structureData?.currentInput, 'Token')],
            ['history-tool', '跨轮重复携带（请求估算）', dictionaryValue(structureData?.pairedCarry, 'Token·次'), dictionaryValue(structureData?.pairedInput, 'Token·次')],
            ['retry-tokens', '已归因重试', dictionaryValue(structureData?.retryTokens, 'Token'), dictionaryValue(structureData?.regularTokens, 'Token')],
          ]),
          h('p', null, '模型实报请求输入 ' + dictionaryValue(structureData?.reportedInput, 'Token')
            + '，单独显示。工具残留使用同口径估算分母。'),
          structureData?.measurementStatus === 'estimated' ? h('p', null, structureData.matchedDispatch
            ? '采样边界为该请求的首个响应事件。'
            : '该请求缺少流式首事件，按日志中回复写入前的可见上下文重建。') : null,
          h('p', null, '历史重复携带只使用有输入用量且能重建工具上下文的成功请求。匹配 '
            + (structureData?.pairedRequests ?? '—') + ' / ' + (structureData?.requestCount ?? '—') + ' 次。'),
          h('p', null, '工具结果大小为估算。残留比例和失败次数用于描述负担，内容质量和换房收益尚无校准。')),
        h('details', { className: 'pressure-section' },
          h('summary', null, '残留年龄与显式失败率'),
          pressureTable(['诊断指标', '当前读数'], [
            ['age-mean', 'Token 加权平均年龄', dictionaryValue(structureData?.ages?.mean, '轮')],
            ['age-median', 'Token 加权年龄中位数', dictionaryValue(structureData?.ages?.median, '轮')],
            ...(structureData?.ages?.older ?? []).map(item =>
              ['age-' + item.rounds, '超过 ' + item.rounds + ' 轮的残留 Token 占比', dictionaryValue(item.share, '%')]),
            ['model-failure', '模型失败率', dictionaryValue(structureData?.modelFailureRate, '%')],
            ['tool-failure', '工具失败率', dictionaryValue(structureData?.toolFailureRate, '%')],
          ])))
      const scoreOf = value => Number.isFinite(value) ? (Math.round((value + Math.abs(value) * Number.EPSILON) * 10) / 10).toFixed(1) : '—'
      const pointText = value => Number.isFinite(value) ? scoreOf(100 * value) : '—'
      const signedScore = value => Number.isFinite(value) ? (value < 0 ? '−' : '+') + scoreOf(Math.abs(value)) : '—'
      const compositeParameters = Object.fromEntries(Object.entries(compositeDefaults).map(([id, defaults]) => [
        id, { ...defaults, ...compositeExperiment[id] },
      ]))
      const subScores = [capacityScore, requestScores?.[1], structureScore]
      const compositeScores = scoreComposite(subScores, compositeParameters, invalidStructure)
      const plans = [
        ['A', '分层加权', 'P_A = 100 × (w_c c + w_r r + w_q q) / (w_c + w_r + w_q)',
          { wc: '容量权重 w_c', wr: '请求权重 w_r', wq: '结构权重 w_q' },
          ['容量、请求、结构贡献（分）：' + (compositeScores.A.contributions?.map(pointText).join(' / ') ?? '—')]],
        ['B', '非线性合成', 'P_B = 100 × [1 − (1−c)^w_c × (1−r)^w_r × (1−q)^w_q]',
          { wc: '容量风险强度 w_c', wr: '请求风险强度 w_r', wq: '结构风险强度 w_q' },
          ['容量、请求、结构剩余因子：' + compositeScores.B.factors.map(value => value?.toFixed(4) ?? '—').join(' × '),
            '乘积：' + (compositeScores.B.product?.toFixed(4) ?? '—')]],
        ['C', '容量主导修正', 'M = (w_r r + w_q q) / (w_r + w_q)；P_C* = 100 × [c + μ(1−c)M]',
          { wr: '请求权重 w_r', wq: '结构权重 w_q', mu: '修正强度 μ' },
          ['联合修正 M：' + (compositeScores.C.mix?.toFixed(4) ?? '—'),
            '基础容量压力：' + pointText(compositeScores.C.base),
            '请求与结构修正：' + signedScore(compositeScores.C.correction == null ? null : 100 * compositeScores.C.correction)]],
      ]
      const comparison = pressure?.usage?.comparison
      const latestRound = comparison?.rounds ?? 0
      const viewingRound = Math.min(latestRound, trendConfig.round ?? latestRound)
      const earlierRound = viewingRound > 0 && viewingRound < latestRound
      const trendChoices = (pressure?.usage?.history ?? []).filter(row => row.current || row.selected)
      const currentTrendId = trendChoices.find(row => row.current)?.id
      const isScenario = scenario || structureScenario
      const childParameters = { capacity: { gamma, horizon, lambda }, request: { rho, beta, tau, recentWeight },
        structure: { toolWeight, epsilon, eta } }
      const historyPage = trendConfig.historyPage ?? 'compare'
      const historyActive = pressureTab === 'history'
      const wantBacktest = historyActive && historyPage === 'backtest'
      const wantAttribution = historyActive && historyPage === 'attribution'
      const trendMulti = trendConfig.multi ?? historyActive
      const currentDiagnostic = earlierRound ? trendData[currentTrendId]?.points[viewingRound - 1]?.snapshot : comparison?.current
      const scoreSnapshot = snapshot => scoreComposite(scoreDiagnostic(snapshot.inputs, childParameters), compositeParameters,
        snapshot.inputs.invalidStructure)
      const currentHistoryScores = currentDiagnostic ? scoreSnapshot(currentDiagnostic) : {}
      const eligible = Object.values(currentHistoryScores).some(value => Number.isFinite(value.score))
      const reasonText = {
        short: '该 Session 尚未达到所选轮次', missing: '该轮诊断数据缺失',
        pending: '该轮分析尚未完成', unavailable: '该轮必要数据无法重建',
        filtered: '用户主动筛选排除（模型或窗口不同）', version: '数据版本不支持重新计算',
      }
      const historical = (comparison?.history ?? []).map(row => {
        const series = trendData[row.id]
        const snapshot = earlierRound ? series?.points[viewingRound - 1]?.snapshot : row.snapshot
        const reason = earlierRound ? !series ? 'pending' : series.status !== 'analyzed' ? 'unavailable'
          : series.points.length < viewingRound ? 'short' : 'missing' : row.reason ?? 'missing'
        if (!snapshot) return { ...row, reason: reasonText[reason] }
        if (!currentDiagnostic) return { ...row, reason: reasonText.missing }
        if (!sameRoundDiagnostic(currentDiagnostic, snapshot)) return { ...row, reason: reasonText.version }
        if (trendConfig.strict && !sameRoundDiagnostic(currentDiagnostic, snapshot, true)) return { ...row, reason: reasonText.filtered }
        const scores = scoreSnapshot(snapshot)
        if (!Object.values(scores).some(value => Number.isFinite(value.score))) return { ...row, reason: reasonText.missing }
        return { ...row, scores, mismatch: !currentDiagnostic.route || currentDiagnostic.route !== snapshot.route
          || snapshot.configurationChanged || currentDiagnostic.configurationChanged }
      })
      const comparable = eligible ? historical.filter(row => row.scores && plans.some(([id]) =>
        Number.isFinite(currentHistoryScores[id]?.score) && Number.isFinite(row.scores[id].score))) : []
      const schemeStats = Object.fromEntries(plans.map(([id]) => [
        id, pressureStatistics(currentHistoryScores[id]?.score, Number.isFinite(currentHistoryScores[id]?.score)
          ? comparable.map(row => row.scores[id].score) : []),
      ]))
      const sampleHint = count => count === 0 ? '暂无可比样本' : count < 5 ? '样本极少，仅供参考' : count < 20 ? '样本有限' : '同轮可比样本'
      const homeSchemeStats = Object.fromEntries(plans.map(([id]) => {
        const latest = comparison?.current
        const score = latest ? scoreSnapshot(latest)[id]?.score : null
        const values = (comparison?.history ?? []).filter(row => row.snapshot && sameRoundDiagnostic(latest, row.snapshot, trendConfig.strict))
        return [id, pressureStatistics(score, Number.isFinite(score) ? values.map(row => scoreSnapshot(row.snapshot)[id]?.score) : [])]
      }))
      const trendIds = trendMulti
        ? (trendConfig.ids ?? (currentTrendId ? [currentTrendId] : [])).filter(id => trendChoices.some(row => row.id === id))
        : currentTrendId ? [currentTrendId] : []
      const attributionId = trendChoices.some(row => row.id === trendConfig.attributionId)
        ? trendConfig.attributionId : currentTrendId ?? trendChoices[0]?.id
      const loadedIds = wantAttribution ? [attributionId].filter(Boolean)
        : wantBacktest || (historyActive && historyPage === 'same' && earlierRound)
          || (historyActive && historyPage === 'compare' && trendConfig.median && !trendMulti)
          ? trendChoices.map(row => row.id)
          : historyActive && historyPage === 'compare' ? trendIds
            : pressureTab === 'current' && currentTrendId ? [currentTrendId] : []
      const trendRequestKey = JSON.stringify(loadedIds)
      useEffect(() => {
        if (tab !== 'memory' || !pressureOpen || !loadedIds.length) return
        let active = true
        setTrendLoading(true)
        async function loadTrends() {
          const data = Object.create(null)
          for (const id of JSON.parse(trendRequestKey)) {
            if (!active) return
            try { data[id] = await jget('/session-pressure?trend=' + encodeURIComponent(id) + (wantAttribution ? '&diagnostics=1' : '')) }
            catch { data[id] = { status: 'unavailable', points: [] } }
          }
          if (active) {
            setTrendData(previous => ({ ...previous, ...data }))
            setTrendLoading(false)
          }
        }
        void loadTrends()
        return () => { active = false }
      }, [wantAttribution, tab, pressureOpen, trendRequestKey, comparison?.rounds, pressureRefresh])

      const schemeColors = { A: '#3589e6', B: '#c96a11', C: '#24885d' }
      const sessionColors = ['#3589e6', '#c96a11', '#24885d', '#9a55cb', '#c94e76']
      const changeTrend = patch => setTrendConfig(previous => ({ ...previous, ...patch }))
      const displayedPlans = !trendMulti && !trendConfig.plan ? ['A', 'B', 'C'] : [trendConfig.plan ?? 'A']
      const trendScoreKey = JSON.stringify([childParameters, compositeParameters])
      const scoredTrends = React.useMemo(() => Object.fromEntries(Object.entries(trendData).map(([id, data]) => [
        id, (data.points ?? []).map(point => {
          const snapshot = point.snapshot
          const children = snapshot ? scoreDiagnostic(snapshot.inputs, childParameters) : null
          return { ...point, children, eligible: children?.every(Number.isFinite) ?? false,
            scores: children ? scoreComposite(children, compositeParameters, snapshot.inputs.invalidStructure) : null }
        }),
      ])), [trendData, trendScoreKey])
      const backtestIds = JSON.stringify(trendChoices.filter(row => !row.current).map(row => row.id))
      const records = React.useMemo(() => wantBacktest || (wantAttribution && trendConfig.attributionForecast)
        ? pressureBacktestRecords(JSON.parse(backtestIds).map(id => [id, scoredTrends[id] ?? []]), compositeParameters)
        : [], [wantBacktest, wantAttribution, trendConfig.attributionForecast, backtestIds, scoredTrends, trendScoreKey])
      const methodLabels = { linear5: '最近 5 轮线性', linear10: '最近 10 轮线性', weighted: '5 / 10 / 20 轮加权' }
      const groupLabels = { overall: '全部', before: '压缩或裁剪前', after: '压缩或裁剪后', neither: '两者皆无' }
      const backtestGroup = trendConfig.backtestGroup ?? 'overall'
      const backtestPlan = trendConfig.backtestPlan ?? 'A'
      const methods = trendConfig.backtestMethods ?? backtestMethods
      const methodsKey = methods.join(',')
      const backtestSelection = React.useMemo(() => {
        const selected = records.filter(row => row.plan === backtestPlan && methods.includes(row.method)
          && row.groups.includes(backtestGroup))
        return trendConfig.backtestCommon ? commonPressureBacktestRecords(selected, methods) : selected
      }, [records, methodsKey, backtestPlan, backtestGroup, trendConfig.backtestCommon])
      const backtest = React.useMemo(() => summarizePressureBacktest(backtestSelection).filter(row =>
        row.plan === backtestPlan && methods.includes(row.method)), [backtestSelection, methodsKey, backtestPlan])
      const barColors = { 5: '#3589e6', 10: '#c96a11', 20: '#24885d' }
      function backtestBars(metric, label) {
        const signed = metric === 'bias'
        const height = 190
        const values = backtest.map(row => row.groups[backtestGroup][metric]).filter(Number.isFinite)
        const limit = Math.max(1, Math.ceil(Math.max(0, ...values.map(Math.abs)) * 10) / 10)
        const y = value => 20 + height * (limit - value) / (signed ? 2 * limit : limit)
        const zero = y(0)
        const ticks = signed ? [-limit, -limit / 2, 0, limit / 2, limit] : [0, limit / 2, limit]
        return h('section', { className: 'pressure-section' },
          h('h4', null, label + '（压力分）'),
          chartBox(h('svg', { viewBox: '0 0 680 250', role: 'group', 'aria-label': label, style: { width: '100%' } },
            ...ticks.map(tick => h('g', { key: tick },
              h('line', { x1: 58, x2: 660, y1: y(tick), y2: y(tick), stroke: 'currentColor',
                opacity: tick === 0 ? .85 : .2, strokeWidth: tick === 0 ? 2 : 1 }),
              h('text', { x: 51, y: y(tick) + 4, textAnchor: 'end', fill: 'currentColor', fontSize: 12 },
                tick === 0 ? '0' : (signed ? signedScore(tick) : scoreOf(tick))))),
            ...methods.map((method, index) => h('text', { key: method, x: 58 + (index + .5) * 602 / methods.length,
              y: 235, fill: 'currentColor', textAnchor: 'middle', fontSize: 13 }, methodLabels[method])),
            ...backtest.map(row => {
              const result = row.groups[backtestGroup]
              const value = result[metric]
              const x = 58 + (methods.indexOf(row.method) + .5) * 602 / methods.length
                + (backtestHorizons.indexOf(row.horizon) - 1) * 47
              const title = methodLabels[row.method] + ' · 提前 ' + row.horizon + ' 轮 · ' + label + ' '
                + (signed ? signedScore(value) : scoreOf(value)) + ' · ' + result.count + ' 次预测 · ' + result.sessions + ' 个 Session'
              if (!Number.isFinite(value)) return h('text', { key: row.method + row.horizon, x, y: zero - 5,
                textAnchor: 'middle', fill: 'currentColor', fontSize: 12 }, '—')
              const barHeight = value === 0 ? 2 : Math.max(1, Math.abs(zero - y(value)))
              return h('g', { key: row.method + row.horizon, tabIndex: 0, 'aria-label': title },
                h('title', null, title),
                h('rect', { x: x - 15, y: value < 0 ? zero : zero - barHeight,
                  width: 30, height: barHeight, fill: barColors[row.horizon] }),
                h('text', { x, y: value < 0 ? Math.min(220, y(value) + 12) : y(value) - 5, textAnchor: 'middle',
                  fill: 'currentColor', fontSize: 11 }, result.count + ' 次'))
            }))),
          h('p', null, ...backtestHorizons.map(horizon => h('span', { key: horizon, style: { marginInlineEnd: 14 } },
            h('span', { style: { color: barColors[horizon] }, 'aria-hidden': true }, '■ '), '提前 ' + horizon + ' 轮'))))
      }
      const detailSessions = [...new Set(backtestSelection.map(row => row.sessionId))]
      const detailSession = detailSessions.includes(trendConfig.backtestSession) ? trendConfig.backtestSession : detailSessions[0]
      const detailMethods = methods.filter(method => backtestSelection.some(row => row.sessionId === detailSession && row.method === method))
      const detailMethod = detailMethods.includes(trendConfig.backtestMethod) ? trendConfig.backtestMethod : detailMethods[0]
      const detailCandidates = backtestSelection.filter(row => row.sessionId === detailSession && row.method === detailMethod)
      const detailOrigins = [...new Set(detailCandidates.map(row => row.origin))]
      const detailOrigin = detailOrigins.includes(trendConfig.backtestOrigin) ? trendConfig.backtestOrigin : detailOrigins[0]
      const detailRecords = detailCandidates.filter(row => row.origin === detailOrigin)
      const detailLast = Math.max(1, ...detailRecords.map(row => row.target))
      const detailPoints = (scoredTrends[detailSession] ?? []).filter(point => point.round <= detailLast)
        .map(point => ({ ...point, score: point.scores?.[backtestPlan]?.score }))
      const detailTargets = new Map(detailRecords.map(row => [row.target, row]))
      const originScore = detailPoints.find(point => point.round === detailOrigin)?.score
      const detailX = round => 48 + 611 * (round - 1) / Math.max(1, detailLast - 1)
      const detailY = value => 217 - 1.93 * value
      const sessionName = id => trendChoices.find(row => row.id === id)?.title || '未命名 Session ' + (detailSessions.indexOf(id) + 1)
      const detailChart = detailRecords.length ? h('section', { className: 'pressure-section' },
        h('h4', null, '真实压力与预测压力'),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 12 } },
          h('label', null, '历史 Session ', h('select', { value: detailSession,
            onChange: event => changeTrend({ backtestSession: event.currentTarget.value }) },
            ...detailSessions.map(id => h('option', { key: id, value: id }, sessionName(id))))),
          h('label', null, '预测方法 ', h('select', { value: detailMethod,
            onChange: event => changeTrend({ backtestMethod: event.currentTarget.value }) },
            ...detailMethods.map(method => h('option', { key: method, value: method }, methodLabels[method])))),
          h('label', null, '预测起点 ', h('select', { value: detailOrigin,
            onChange: event => changeTrend({ backtestOrigin: Number(event.currentTarget.value) }) },
            ...detailOrigins.map(round => h('option', { key: round, value: round }, '第 ' + round + ' 轮'))))),
        chartBox(h('svg', { viewBox: '0 0 680 255', role: 'group', 'aria-label': '真实压力与预测压力', style: { width: '100%' } },
          ...[0, 25, 50, 75, 100].map(value => h('g', { key: value },
            h('line', { x1: 48, x2: 660, y1: detailY(value), y2: detailY(value), stroke: 'currentColor', opacity: .2 }),
            h('text', { x: 40, y: detailY(value) + 4, textAnchor: 'end', fill: 'currentColor', fontSize: 12 }, value))),
          ...trendSegments(detailPoints).map((segment, i) => h('polyline', { key: 'actual:' + i, stroke: '#3589e6',
            strokeWidth: 2, fill: 'none', points: segment.map(point => detailX(point.round) + ',' + detailY(point.score)).join(' ') })),
          ...detailPoints.filter(point => point.markers.length).map(point => h('g', { key: 'event:' + point.round, tabIndex: 0 },
            h('title', null, '第 ' + point.round + ' 轮 · ' + point.markers.map(marker => marker.type).join(' / ')),
            h('line', { x1: detailX(point.round), x2: detailX(point.round), y1: 20, y2: 217, stroke: 'currentColor', opacity: .3, strokeDasharray: '2 4' }),
            h('circle', { cx: detailX(point.round), cy: 20, r: 4, fill: 'currentColor' }))),
          h('line', { x1: detailX(detailOrigin), x2: detailX(detailOrigin), y1: 24, y2: 217, stroke: 'currentColor', opacity: .7 }),
          ...detailRecords.map(row => h('line', { key: 'future:' + row.target, x1: detailX(detailOrigin), y1: detailY(originScore),
            x2: detailX(row.target), y2: detailY(row.estimate), stroke: '#c96a11', strokeWidth: 2, strokeDasharray: '6 5' })),
          ...detailPoints.filter(point => Number.isFinite(point.score)).map(point => {
            const row = detailTargets.get(point.round)
            const text = '第 ' + point.round + ' 轮 · 实际 ' + scoreOf(point.score)
              + (row ? ' · 预测 ' + scoreOf(row.estimate) + ' · 误差 ' + signedScore(row.estimate - row.actual) : '')
            return h('g', { key: 'point:' + point.round, tabIndex: row || point.round === detailOrigin ? 0 : undefined, 'aria-label': text },
              h('title', null, text),
              h('circle', { cx: detailX(point.round), cy: detailY(point.score), r: 3, fill: '#3589e6' }),
              row ? h('circle', { cx: detailX(point.round), cy: detailY(row.estimate), r: 5, fill: '#c96a11' }) : null)
          }),
          ...[...new Set([1, detailOrigin, ...detailRecords.map(row => row.target)])].map(round =>
            h('text', { key: round, x: detailX(round), y: 239, fill: 'currentColor', fontSize: 12, textAnchor: 'middle' }, round)))),
        h('p', null, '蓝实线为真实压力，橙虚线通向各有效预测目标。竖线标出预测起点及已记录事件。'),
        pressureTable(['目标轮', '实际', '预测', '误差', '归因'], detailRecords.map(row =>
          [row.target, row.target, scoreOf(row.actual), scoreOf(row.estimate), signedScore(row.estimate - row.actual),
            h('button', { type: 'button', onClick: () => changeTrend({ historyPage: 'attribution', attributionId: row.sessionId,
              attributionStart: row.origin, attributionEnd: row.target, attributionPlan: row.plan,
              attributionForecast: { method: row.method } }) }, '分析本次预测误差')])))
        : h('p', null, '当前筛选下暂无有效的逐次预测。')
      const pressureBacktest = h('section', { className: 'pressure-section' },
        h('h4', null, '历史预测回测 v0.1'),
        !wantBacktest ? null : h('div', null,
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 12 } },
            h('label', null, '综合公式 ', h('select', { value: backtestPlan,
              onChange: event => changeTrend({ backtestPlan: event.currentTarget.value }) },
              ...plans.map(([key, name]) => h('option', { key, value: key }, key + ' · ' + name)))),
            h('label', null, '事件分组 ', h('select', { value: backtestGroup,
              onChange: event => changeTrend({ backtestGroup: event.currentTarget.value }) },
              ...Object.entries(groupLabels).map(([key, label]) => h('option', { key, value: key }, label)))),
            h('label', null, h('input', { type: 'checkbox', checked: !!trendConfig.backtestCommon,
              onChange: event => changeTrend({ backtestCommon: event.currentTarget.checked }) }), ' 共同样本比较')),
          h('fieldset', null, h('legend', null, '参与比较的预测方法'),
            ...backtestMethods.map(method => h('label', { key: method, style: { marginInlineEnd: 12 } },
              h('input', { type: 'checkbox', checked: methods.includes(method), disabled: methods.length === 1 && methods.includes(method),
                onChange: event => {
                  const checked = event.currentTarget.checked
                  changeTrend({ backtestMethods: backtestMethods.filter(id => id === method ? checked : methods.includes(id)) })
                } }), ' ' + methodLabels[method]))),
          h('p', { className: 'hint' }, trendConfig.backtestCommon
            ? '各方法在同一提前轮数使用相同的 Session、起点与目标轮。'
            : '各方法使用各自的有效预测。柱旁标注预测次数，样本集合可能不同。'),
          trendLoading ? h('p', { role: 'status' }, '正在重建历史数据…') : null,
          backtestBars('mae', 'MAE 对比'),
          backtestBars('bias', '预测偏差'),
          detailChart,
          h('details', { className: 'pressure-section' }, h('summary', null, '回测统计明细'),
          h('div', { style: { overflowX: 'auto' } }, pressureTable(['预测方法', '提前轮数', '方案', '有效预测', '会话数', 'MAE', '偏差'],
            backtest.map(row => {
              const result = row.groups[backtestGroup]
              return [row.method + ':' + row.horizon + ':' + row.plan, methodLabels[row.method], row.horizon,
                row.plan, result.count, result.sessions, scoreOf(result.mae), signedScore(result.bias)]
            }))))))
      const trendSeriesKey = JSON.stringify([trendIds, displayedPlans, trendChoices.map(row => [row.id, row.title])])
      const { series, currentTrend, maxRound, firstRound } = React.useMemo(() => {
        const series = trendIds.flatMap((id, index) => displayedPlans.map(plan => ({
          id: id + ':' + plan, label: trendMulti ? (trendChoices.find(row => row.id === id)?.title || (id === currentTrendId ? '当前 Session' : '未命名 Session ' + (index + 1))) : plan,
          sessionLabel: trendMulti ? null : (trendChoices.find(row => row.id === id)?.title || '当前 Session'),
          color: trendMulti ? sessionColors[index] : schemeColors[plan],
          points: (scoredTrends[id] ?? []).map(point => ({ ...point, score: point.scores?.[plan].score })),
        })))
        const currentTrend = scoredTrends[currentTrendId] ?? []
        const historicalTrends = trendConfig.median && !trendMulti
          ? trendChoices.filter(row => row.id !== currentTrendId).map(row => scoredTrends[row.id] ?? []) : []
        const maxRound = Math.max(1, ...series.map(line => line.points.findLast(point => Number.isFinite(point.score))?.round ?? 0))
        const firstRound = trendConfig.range ? Math.max(1, maxRound - trendConfig.range + 1) : 1
        if (historicalTrends.length) for (const plan of displayedPlans) {
          series.push({ id: 'median:' + plan, label: plan + ' 历史中位数', color: schemeColors[plan], dashed: true,
            points: currentTrend.filter(point => point.round >= firstRound && point.round <= maxRound).map(point => {
              const history = historicalTrends.map(other => other[point.round - 1]).filter(other =>
                Number.isFinite(point.scores?.[plan].score) && Number.isFinite(other?.scores?.[plan].score)
                  && sameRoundDiagnostic(point.snapshot, other.snapshot, trendConfig.strict))
              const stats = pressureStatistics(point.scores?.[plan].score, history.map(other => other.scores[plan].score))
              return { round: point.round, score: stats.median, count: stats.count }
            }) })
        }
        return { series, currentTrend, maxRound, firstRound }
      }, [scoredTrends, trendSeriesKey, trendMulti, trendConfig.median, trendConfig.strict, trendConfig.range, currentTrendId])
      const trendX = round => maxRound === firstRound ? 386 : 46 + 680 * (round - firstRound) / (maxRound - firstRound)
      const trendY = score => 236 - score * 2.1
      const shownSeries = series.map(line => ({ ...line, points: line.points.filter(point => point.round >= firstRound && point.round <= maxRound) }))
      const shownMarkers = (trendMulti ? trendIds.flatMap(id => (scoredTrends[id] ?? [])
        .map(point => ({ ...point, markerId: id, markerLabel: trendChoices.find(row => row.id === id)?.title || 'Session' })))
        : currentTrend).filter(point => point.round >= firstRound && point.round <= maxRound)
      const focusRound = Math.min(maxRound, Math.max(firstRound, trendFocus ?? (viewingRound || maxRound)))
      const routeDetails = point => {
        const route = safeRoute(point.snapshot?.route)
        const tokens = route && route[2] != null ? (Number.isFinite(Number(route[2])) ? Number(route[2]).toLocaleString() : String(route[2])) : '—'
        return (route ? ' · ' + String(route[1] ?? '—') + ' / ' + tokens + ' Token' : '')
          + (point.switched || point.snapshot?.configurationChanged ? ' · 曾切换配置' : '')
      }
      const chooseRound = round => {
        setTrendFocus(round > latestRound ? round : null)
        changeTrend({ round: Math.min(latestRound, round) })
      }
      const pointerRound = event => {
        const bounds = event.currentTarget.getBoundingClientRect()
        return bounds.width > 0 ? firstRound + Math.round((maxRound - firstRound)
          * Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width))) : focusRound
      }
      const focusDetails = shownSeries.flatMap(line => {
        const point = line.points.find(item => item.round === focusRound)
        return point ? [[line.sessionLabel, line.label].filter(Boolean).join(' · ') + ' ' + scoreOf(point.score) + routeDetails(point)
          + (point.count == null ? '' : '（' + point.count + ' 个样本）')] : []
      })
      const markerText = marker => marker.type + (marker.time == null ? '' : ' · ' + new Date(marker.time).toLocaleString())
        + (Number.isFinite(marker.tokenChange) ? ' · ' + signedScore(marker.tokenChange) + ' Token' : '')
      const plotTicks = [...new Set(Array.from({ length: 6 }, (_, i) => Math.round(firstRound + (maxRound - firstRound) * i / 5)))]
      const trendChart = h('section', { className: 'pressure-section' },
        h('h4', null, '压力走势与多 Session 对比'),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '12px' } },
          h('label', null, '模式 ', h('select', { value: trendMulti ? 'multi' : 'single',
            onChange: event => changeTrend({ multi: event.currentTarget.value === 'multi', plan: null }) },
            h('option', { value: 'single' }, '当前 Session'), h('option', { value: 'multi' }, '多 Session'))),
          h('label', null, '公式 ', h('select', { value: trendConfig.plan ?? (trendMulti ? 'A' : ''),
            onChange: event => changeTrend({ plan: event.currentTarget.value || null }) },
            trendMulti ? null : h('option', { value: '' }, 'A + B + C'),
            ...plans.map(([id, name]) => h('option', { key: id, value: id }, id + ' · ' + name)))),
          h('label', null, '轮次范围 ', h('select', { value: trendConfig.range ?? 0,
            onChange: event => changeTrend({ range: Number(event.currentTarget.value) }) },
            ...[0, 10, 20, 50].map(value => h('option', { key: value, value }, value ? '最近 ' + value + ' 轮' : '全部轮次')))),
          trendMulti ? null : h('label', null,
            h('input', { type: 'checkbox', checked: !!trendConfig.median,
              onChange: event => changeTrend({ median: event.currentTarget.checked }) }), ' 历史同轮次中位数')),
        trendMulti ? h('div', null, h('p', null, '最多选择 5 个 Session。历史候选来自历史页勾选的会话。'),
          ...trendChoices.map((row, index) => h('label', { key: row.id, style: { display: 'block' } },
            h('input', { type: 'checkbox', checked: trendIds.includes(row.id), disabled: trendIds.length >= 5 && !trendIds.includes(row.id),
              onChange: event => changeTrend({ ids: event.currentTarget.checked ? [...trendIds, row.id] : trendIds.filter(id => id !== row.id) }) }),
            ' ' + (row.current ? '当前 Session' : row.title || '未命名 Session ' + (index + 1))))) : null,
        !historyActive || historyPage !== 'compare' ? null : h('div', null,
          trendLoading ? h('p', { role: 'status' }, '正在重建逐轮诊断…') : null,
          isScenario ? h('p', { className: 'hint' }, '走势使用轮末实际采样，情景覆盖仅作用于实时试算卡片。') : null,
          !trendLoading && (loadedIds.some(id => trendData[id]?.status !== 'analyzed'))
            ? h('p', { className: 'hint' }, '部分会话的日志不可用或超出本地分析范围。') : null,
          !shownSeries.some(line => line.points.some(point => Number.isFinite(point.score))) ? h('p', null, '该范围暂无可绘制的完整轮末读数。') : null,
          shownSeries.length ? chartBox(h('svg', { viewBox: '0 0 750 282', role: 'group', 'aria-label': '用户已完成轮次与压力分',
            style: { width: '100%', height: 'auto', minHeight: '160px' } },
            ...[0, 25, 50, 75, 100].map(score => h('g', { key: score },
              h('line', { x1: 46, x2: 726, y1: trendY(score), y2: trendY(score), stroke: 'currentColor', opacity: .14 }),
              h('text', { x: 38, y: trendY(score) + 4, textAnchor: 'end', fill: 'currentColor', fontSize: 12 }, score))),
            ...plotTicks.map(round => h('text', { key: round, x: trendX(round), y: 253, textAnchor: 'middle', fill: 'currentColor', fontSize: 12 }, round)),
            h('text', { x: 386, y: 273, textAnchor: 'middle', fill: 'currentColor', fontSize: 12 }, '已完成用户轮次'),
            ...shownMarkers.flatMap(point => point.markers.length ? [h('g', { key: 'event:' + (point.markerId ?? '') + ':' + point.round, tabIndex: 0 },
              h('title', null, '第 ' + point.round + ' 轮 · ' + (point.markerLabel ? point.markerLabel + ' · ' : '') + point.markers.map(markerText).join(' / ')),
              h('line', { x1: trendX(point.round), x2: trendX(point.round), y1: 25, y2: 236,
                stroke: 'currentColor', opacity: .35, strokeDasharray: '3 3' }),
              h('circle', { cx: trendX(point.round), cy: 25, r: 4, fill: 'currentColor' }))] : []),
            ...shownSeries.map(line => h('g', { key: line.id },
              ...trendSegments(line.points).map((segment, i) => h('polyline', { key: i, fill: 'none', stroke: line.color, strokeWidth: 2,
                strokeDasharray: line.dashed ? '6 4' : undefined,
                points: segment.map(point => trendX(point.round) + ',' + trendY(point.score)).join(' ') })),
              ...line.points.filter(point => Number.isFinite(point.score) && (line.points.length <= 100 || point.round === focusRound
                || !Number.isFinite(line.points[point.round - firstRound - 1]?.score)
                || !Number.isFinite(line.points[point.round - firstRound + 1]?.score))).map(point => {
                const label = [line.sessionLabel, line.label].filter(Boolean).join(' · ')
                  + ' · 第 ' + point.round + ' 轮 · ' + scoreOf(point.score) + ' 分' + routeDetails(point)
                  + (point.count == null ? '' : ' · ' + point.count + ' 个样本')
                return h('circle', { key: point.round, cx: trendX(point.round), cy: trendY(point.score), r: 3.5,
                  fill: line.color, tabIndex: point.round === line.points.at(-1)?.round ? 0 : undefined,
                  'aria-label': label }, h('title', null, label))
              }))),
            h('line', { x1: trendX(focusRound), x2: trendX(focusRound), y1: 25, y2: 236,
              stroke: 'currentColor', opacity: .3, pointerEvents: 'none' }),
            h('rect', { x: 46, y: 32, width: 680, height: 204, fill: 'transparent',
              onPointerMove: event => setTrendFocus(pointerRound(event)),
              onPointerLeave: () => setTrendFocus(null),
              onClick: event => chooseRound(pointerRound(event)) }))) : null,
          shownSeries.length ? h('div', null,
            h('label', null, '查看第 ' + focusRound + ' 轮 ', h('input', { type: 'range', min: firstRound, max: maxRound,
              value: focusRound, onChange: event => chooseRound(event.currentTarget.valueAsNumber) })),
            h('button', { type: 'button', onClick: () => { setTrendFocus(null); changeTrend({ round: null }) } }, '最新轮次'),
            h('p', null, focusDetails.length ? focusDetails.join(' · ') : '该轮暂无压力读数'),
            ...((shownMarkers.find(point => point.round === focusRound)?.markers ?? [])
              .map((marker, index) => h('p', { key: index }, markerText(marker))))) : null,
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '12px' } }, ...shownSeries.map(line =>
            h('span', { key: line.id }, h('span', { style: { color: line.color }, 'aria-hidden': true }, line.dashed ? '┄ ' : '━ '), line.label))),
          h('p', { className: 'hint' }, '断点表示该轮缺少必要诊断。纵向虚线标记模型、窗口或真实压缩与裁剪事件。')))
      const overallScores = Object.values(compositeScores).map(item => item.score).filter(Number.isFinite)
      const compositeCalculation = h('section', { className: 'card load-panel', style: { minWidth: 0 } },
        h('h4', null, '综合压力公式'),
        h('p', { className: 'hint' }, '容量 / 请求 / 结构：' + subScores.map(scoreOf).join(' / ') + ' 分 · ' + pressureVersions.composite
          + (isScenario ? ' · 使用子模块情景输入' : '')),
        overallScores.length > 1 ? h('p', null, '最大分差：' + scoreOf(Math.max(...overallScores) - Math.min(...overallScores)) + ' 分') : null,
        ...plans.map(([id, name, formula, labels, details]) => {
          const params = compositeParameters[id]
          const setParams = update => setCompositeExperiment(previous => ({ ...previous, [id]: update(previous[id] ?? {}) }))
          return h('section', { key: id, className: 'card load-panel', style: { minWidth: 0 } },
            h('h4', null, id + ' · ' + name + ' · ' + scoreOf(compositeScores[id].score) + ' / 100'),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '12px' } },
              ...Object.entries(labels).map(([key, label]) => h('label', { key },
                label + ' ' + params[key].toFixed(2) + ' ',
                h('input', { type: 'range', min: 0, max: 1, step: .01, value: params[key],
                  onChange: event => {
                    const value = event.currentTarget.valueAsNumber
                    setParams(previous => ({ ...previous, [key]: value }))
                  } }))),
              h('button', { type: 'button', onClick: () => setParams(() => ({})) }, '重置默认参数')),
            id === 'B' && compositeScores.B.disabled ? h('p', null, '全部风险贡献已关闭') : null,
            h('details', { className: 'pressure-section' },
              h('summary', null, '公式与计算明细'),
              h('p', null, formula),
              h('p', null, 'c、r、q = 三个子压力分别除以 100。'),
              id === 'A' ? h('p', null, '权重总和为 0 时显示 —。') : null,
              id === 'B' ? h('p', null, '风险强度分别生效；强度为 0 时对应因子为 1。') : null,
              id === 'C' ? h('p', null, '请求与结构权重总和为 0 时 M = 0。μ 为试算参数。') : null,
              ...details.map(line => h('p', { key: line }, line))))
        }))
      const sameRoundPanel = h('section', { className: 'pressure-section' },
          h('h4', null, '历史同轮次对比'),
          h('p', null, '当前已完成 ' + (latestRound || '—') + ' 轮 · 查看第 ' + (viewingRound || '—')
            + ' 轮 · 可比较历史会话 ' + comparable.length + ' 个'),
          latestRound ? h('label', null, '当前查看轮次 ', h('input', { type: 'range', min: 1, max: latestRound,
            value: viewingRound, onChange: event => chooseRound(event.currentTarget.valueAsNumber) })) : null,
          h('label', null, h('input', { type: 'checkbox', checked: !!trendConfig.strict,
            onChange: event => changeTrend({ strict: event.currentTarget.checked }) }), ' 仅同配置'),
          h('p', { className: 'hint' }, eligible ? sampleHint(comparable.length) : '当前选定轮的诊断正在重建或数据缺失。'),
          comparable.some(row => row.mismatch) ? h('p', { className: 'hint' },
            '包含不同模型或上下文窗口的 Session。分数经过各自窗口归一化，但跨模型可比性尚未校准。') : null,
          safeRoute(currentDiagnostic?.route) ? h('p', null, '比较配置：' + safeRoute(currentDiagnostic.route).map(value => String(value ?? '—')).join(' / ')) : null,
          comparison?.saveFailed ? h('p', { role: 'status' }, '轮末诊断快照保存失败。') : null,
          h('div', { style: { overflowX: 'auto' } }, pressureTable(['方案', '轮末分数', '样本数', '同轮中位数', '百分位', '与中位数差值'],
            plans.map(([id, name]) => {
              const score = currentHistoryScores[id]?.score
              const stats = schemeStats[id]
              return [id, id + ' · ' + name, scoreOf(score), stats.count, scoreOf(stats.median),
                stats.percentile == null ? '—' : scoreOf(stats.percentile) + '%', signedScore(stats.difference)]
            }))),
          h('p', { className: 'hint' }, '百分位 =（严格较低的样本数 + 一半的同分样本数）÷ 有效样本数。'),
          historical.some(row => row.reason) ? h('details', { className: 'pressure-section' },
            h('summary', null, '不可比较的历史会话'),
            pressureTable(['会话', '原因'], historical.filter(row => row.reason).map(row => [row.id, row.title || '未命名会话', row.reason]))) : null)

      const pressureGrid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 165px), 1fr))', gap: 12 }
      const scoreNames = ['容量', '请求', '结构']
      const childColors = ['#5c9ded', '#cc8b46', '#58ab86']
      const currentSeries = scoredTrends[currentTrendId] ?? []
      const latestPoint = currentSeries.at(-1)
      const priorPoint = currentSeries.find(point => point.round === latestPoint?.round - 5)
      const rowFor = (id, label, scope) => dictionary.find(metric => metric.id === id)?.rows.find(row =>
        row.label === label && (!scope || row.scope === scope))
      const measureText = row => dictionaryValue(row?.value, row?.unit)
      const summaryMeasures = [
        ['上下文占用率', rowFor('C', '窗口占用率')], ['剩余窗口', rowFor('C', '剩余容量')],
        ['最近 10 轮平均净增长', rowFor('G', '平均净增长', '最近 10 轮')],
        ['平均每轮消耗', rowFor('U', '平均每轮消耗')], ['工具结果残留', rowFor('T', '残留占比')],
        ['缓存未命中', rowFor('K', '未命中比例')], ['缓存报告覆盖', rowFor('K', '缓存统计覆盖率')],
      ]

      function pressureLines(points, lines, endpoints = []) {
        const first = points[0]?.round ?? 1
        const last = points.at(-1)?.round ?? first
        const x = round => 43 + 617 * (round - first) / Math.max(1, last - first)
        const y = score => 189 - score * 1.65
        if (!points.some(point => lines.some(line => Number.isFinite(line.read(point))))) {
          return h('p', { className: 'hint' }, '暂无可绘制的轮末分数。')
        }
        return chartBox(h('svg', { viewBox: '0 0 680 220', role: 'group', 'aria-label': '轮末压力走势（0–100）', style: { width: '100%' } },
          ...[0, 25, 50, 75, 100].map(value => h('g', { key: value },
            h('line', { x1: 43, x2: 660, y1: y(value), y2: y(value), stroke: 'currentColor', opacity: .16 }),
            h('text', { x: 35, y: y(value) + 4, fill: 'currentColor', fontSize: 12, textAnchor: 'end' }, value))),
          ...[...new Set([first, Math.floor((first + last) / 2), last])].map(round => h('text', {
            key: round, x: x(round), y: 209, fill: 'currentColor', fontSize: 12, textAnchor: 'middle',
          }, round)),
          ...endpoints.map((round, index) => h('line', { key: index, x1: x(round), x2: x(round), y1: 20, y2: 190,
            stroke: 'currentColor', strokeDasharray: '4 3', opacity: .6 })),
          ...lines.flatMap(line => trendSegments(points.map(point => ({ round: point.round, score: line.read(point) })))
            .map((segment, i) => h('polyline', { key: line.label + ':' + i, stroke: line.color, strokeWidth: 2,
              fill: 'none', points: segment.map(point => x(point.round) + ',' + y(point.score)).join(' ') }))),
          ...points.flatMap(point => {
            const values = lines.map(line => [line, line.read(point)]).filter(([, score]) => Number.isFinite(score))
            const label = ['第 ' + point.round + ' 轮', ...values.map(([line, score]) => line.label + ' ' + scoreOf(score) + ' 分'),
              routeDetails(point), ...point.markers.map(marker => marker.type)].filter(Boolean).join(' · ')
            return values.length || point.markers.length ? [h('g', { key: point.round, tabIndex: 0, 'aria-label': label },
              h('title', null, label),
              ...values.map(([line, score]) => h('circle', { key: line.label, cx: x(point.round), cy: y(score), r: 3, fill: line.color })),
              point.markers.length ? h('path', { d: 'M ' + x(point.round) + ' 13 l 4 4 -4 4 -4 -4 z', fill: 'currentColor' }) : null)] : []
          })))
      }
      function lineToggles(key, options) {
        const hidden = trendConfig[key] ?? []
        return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 12 } }, ...options.map(item => h('label', { key: item.id },
          h('input', { type: 'checkbox', checked: !hidden.includes(item.id), onChange: event => changeTrend({
            [key]: event.currentTarget.checked ? hidden.filter(id => id !== item.id) : [...hidden, item.id],
          }) }), h('span', { style: { color: item.color } }, ' ' + item.label))))
      }
      const currentLines = plans.map(([id]) => ({ id, label: id, color: schemeColors[id], read: point => point.scores?.[id]?.score }))
      const currentRange = trendConfig.currentRange ?? 20
      const homePoints = currentRange ? currentSeries.slice(-currentRange) : currentSeries
      const recentChanges = currentSeries.slice(-10).flatMap((point, index, recent) => plans.flatMap(([id]) => {
        const previous = recent[index - 1]
        const before = previous?.scores?.[id]?.score
        const after = point.scores?.[id]?.score
        return previous?.round === point.round - 1 && Number.isFinite(before) && Number.isFinite(after) && before !== after
          ? [{ round: point.round, id, difference: after - before }] : []
      })).sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference)).slice(0, 3)
      const currentCards = h('div', { style: pressureGrid }, ...plans.map(([id, name], index) => {
        const stats = homeSchemeStats[id]
        const last = latestPoint?.scores?.[id]?.score
        const previous = priorPoint?.scores?.[id]?.score
        return h('section', { key: id, className: 'card', style: { minWidth: 0, borderBlockStart: '3px solid ' + schemeColors[id] } },
          h('h4', null, id + ' · ' + name),
          pressureMetric('当前实时压力', scoreOf(compositeScores[id].score) + ' / 100',
            ['综合均衡视角', '多维风险视角', '容量优先视角'][index]),
          h('div', { className: 'hint' }, '最近完成轮变化（5 轮） ' + (Number.isFinite(last) && Number.isFinite(previous) ? signedScore(last - previous) : '—')),
          h('div', { className: 'hint' }, '轮末历史同轮次 · 百分位 ' + (Number.isFinite(stats.percentile) ? scoreOf(stats.percentile) + '%' : '—')
            + ' · 中位数差 ' + signedScore(stats.difference)),
          h('div', { className: 'hint' }, stats.count ? stats.count + ' 个历史样本' : '暂无可比样本'))
      }))
      const advice = sessionCapacityAdvice(occupancy, observedGrowth)
      const capacityStatus = {
        continue: ['✓', '继续使用', '#58ab86', '当前窗口仍有余量，可以继续使用这个会话。'],
        watch: ['◉', '继续使用，留意变化', '#5c9ded', '可以继续使用，接下来留意上下文占用的变化。'],
        prepare: ['△', '建议准备新会话', '#cc8b46', '建议在下一段任务前准备新会话，给后续对话留出空间。'],
        switch: ['!', '强烈建议切换', '#db726b', '当前上下文已接近或达到有效窗口上限，建议在下一段任务前改用新会话。'],
        unknown: ['?', '数据不足，暂不能判断', '#8e99a7', '缺少有效窗口或当前请求输入，暂时无法判断容量余量。'],
      }[advice.level]
      const unstableTrend = growthWindows.some(window => window.rounds <= 10 && window.compacted)
        || currentSeries.slice(-10).some(point => point.markers.some(marker =>
          ['压缩成功', '裁剪', '模型切换', '窗口切换'].includes(marker.type)))
      const occupancyText = value => Number.isFinite(value) ? scoreOf(value) + '%' : '—'
      const tShare = structureData?.currentShare
      const evidence = [
        [Number.isFinite(occupancy) ? '当前窗口已使用 ' + occupancyText(occupancy) : '当前占用未知',
          '最新模型请求实报输入 ' + measureText(rowFor('C', '请求输入'))
            + '，有效窗口 ' + measureText(rowFor('C', '有效窗口'))
            + '，剩余 ' + measureText(rowFor('C', '剩余容量')) + '。占用率按本次请求的输入除以有效窗口计算。'],
        [advice.five == null ? '近期趋势未知' : observedGrowth < 0 ? '最近可比轮次的占用呈净下降'
          : advice.five >= 95 - 1e-10 ? '按近期趋势，5 轮后可能接近窗口上限'
            : advice.ten >= 85 - 1e-10 ? '按近期趋势，10 轮后可能达到较高占用'
              : '按近期趋势，10 轮内预计低于 85%',
          advice.five == null ? '缺少当前占用或可比的轮末增长采样。' : '当前加权净增长 '
            + signedScore(observedGrowth) + ' 个百分点/轮，复用 C + G 的近期窗口加权和容量推演。'
            + '预计占用以 0–100% 显示。'],
        ...(Number.isFinite(tShare) && tShare >= .5 ? [[
          '工具结果约占宿主可见请求的一半或更多',
          '同请求估算占比 ' + dictionaryValue(tShare, '%') + '。这描述工具内容占用，仅用于解释压力来源。',
        ]] : []),
      ]
      const adviceCard = h('section', { className: 'card', style: { borderInlineStart: '4px solid ' + capacityStatus[2] } },
        h('h4', { className: 'load-heading' }, h('span', null,
          h('span', { 'aria-hidden': true, style: { color: capacityStatus[2], marginInlineEnd: 8 } }, capacityStatus[0]), capacityStatus[1]),
        h('span', { className: 'hint' }, '实验规则 · 阈值尚未校准')),
        h('p', null, capacityStatus[3]),
        h('ul', null, ...evidence.map(([label]) => h('li', { key: label }, label))))
      const adviceDetails = h('section', { className: 'card' }, h('h4', null, '为什么这样判断'),
        h('div', { style: pressureGrid },
          ...[['当前占用', occupancy], ['预计 5 轮后', advice.five], ['预计 10 轮后', advice.ten]].map(([label, value]) =>
            h('div', { key: label }, pressureMetric(label, occupancyText(value))))),
        advice.five == null ? h('p', { className: 'hint' }, '趋势未知，现有建议仅依据可用的当前占用。')
          : h('p', { className: 'hint' }, '按当前增长趋势估算，不保证实际结果。'),
        unstableTrend ? h('p', { className: 'hint' }, '近期记录了压缩、裁剪或配置切换，趋势可能不稳定。') : null,
        h('details', { className: 'pressure-section' }, h('summary', null, '查看具体依据'),
          ...evidence.map(([label, detail]) => h('details', { key: label }, h('summary', null, label), h('p', null, detail))),
          h('p', { className: 'hint' }, '建议采用真实采样和固定的 5、10 轮窗口。公式试算、A/B/C 分数与累计用量用于分析，不参与建议分级。'),
          h('button', { type: 'button', onClick: () => setPressureTab('factors') }, '查看诊断指标')))
      const pressureCurrent = h('div', { className: 'load-panel' }, adviceCard, currentCards,
        isScenario ? h('p', { className: 'hint' }, 'A/B/C 使用当前情景参数试算。') : null,
        invalidStructure ? h('p', { role: 'alert' }, '工具残留数据异常，当前 T + E 和 A/B/C 分数无效。') : null,
        adviceDetails,
        h('section', { className: 'card' },
          h('h4', null, '压力走势'),
          h('label', null, '轮次范围 ', h('select', { value: currentRange,
            onChange: event => changeTrend({ currentRange: Number(event.currentTarget.value) }) },
            ...[10, 20, 50, 0].map(value => h('option', { key: value, value }, value ? '最近 ' + value + ' 轮' : '全部轮次')))),
          lineToggles('homeHidden', currentLines),
          pressureLines(homePoints, currentLines.filter(line => !(trendConfig.homeHidden ?? []).includes(line.id))),
          h('button', { type: 'button', onClick: () => { changeTrend({ historyPage: 'compare' }); setPressureTab('history') } }, '查看完整压力走势'),
          h('button', { type: 'button', onClick: () => { changeTrend({ historyPage: 'same', round: null }); setPressureTab('history') } }, '查看历史同轮次比较')),
        h('section', { className: 'card' },
          h('h4', null, '压力构成'),
          h('div', { style: pressureGrid }, ...['C + G · 容量压力', 'U + A + K · 请求负担', 'T + E · 结构与稳定性'].map((name, index) => {
            const last = latestPoint?.children?.[index]
            const previous = priorPoint?.children?.[index]
            return h('div', { key: name }, pressureMetric(name, scoreOf(subScores[index]) + ' / 100',
              '近 5 轮 ' + (Number.isFinite(last) && Number.isFinite(previous) ? signedScore(last - previous) : '—')),
              Number.isFinite(subScores[index]) ? h('progress', { max: 100, value: subScores[index], 'aria-label': name }) : null)
          })),
          h('button', { type: 'button', onClick: () => setPressureTab('calculation') }, '查看详细计算方式')),
        h('section', { className: 'card' }, h('h4', null, '关键诊断'),
          h('div', { style: pressureGrid }, ...summaryMeasures.map(([name, row]) => h('div', { key: name },
            pressureMetric(name, measureText(row), row?.confidence))),
            pressureMetric('最近失败与重试', latestUsage ? latestUsage.attempts + ' 次尝试失败 · ' + latestUsage.retries + ' 次已匹配重试' : '—'))),
        h('details', { className: 'pressure-section' }, h('summary', null, '近期变化与事件'),
          recentChanges.length ? h('ul', null, ...recentChanges.map(row => h('li', { key: row.round + ':' + row.id },
            '第 ' + row.round + ' 轮 · 方案 ' + row.id + ' ' + signedScore(row.difference) + ' 分'))) : null,
          eventTable(currentSeries.slice(-10))))
      const toolOrder = trendConfig.toolOrder ?? 'tokens'
      const currentTools = (pressure?.usage?.toolResults ?? []).slice().sort((a, b) => toolOrder === 'turn'
        ? b.turn - a.turn : toolOrder === 'age' ? a.turn - b.turn : b.tokens - a.tokens)
      const rawRecords = new Map((pressure?.usage?.roundDiagnostics ?? []).map(row => [row.turn, row]))
      const roundNumbers = [...new Set([...rows.map(row => row.turn), ...rawRecords.keys()])].sort((a, b) =>
        trendConfig.roundAscending ? a - b : b - a)
      const sampleByRound = new Map(rows.map(row => [row.turn, row]))
      const diagnosticsView = h('div', { className: 'load-panel' },
        h('div', { style: pressureGrid }, ...dictionary.map(metric => {
          const row = metric.rows.find(value => Number.isFinite(value.value))
          return h('div', { key: metric.id, className: 'card' }, pressureMetric(metric.id + ' · ' + metric.title,
            measureText(row), row ? row.scope + ' · ' + row.confidence : '缺少数据'))
        })),
        pressureFactors, contextDiagnostics,
        h('details', { className: 'pressure-section' }, h('summary', null, '工具结果分析'),
          h('label', null, '查看 ', h('select', { value: trendConfig.toolView ?? 'retained',
            onChange: event => changeTrend({ toolView: event.currentTarget.value }) },
            h('option', { value: 'retained' }, '当前残留'), h('option', { value: 'carry' }, '历史累计携带'))),
          trendConfig.toolView === 'carry'
            ? pressureTable(['工具', '采样调用数', '轮末采样 Token', '跨轮可见次数', '累计重复携带 Token（估算）'],
              [...new Set([...tools.map(row => row.name), ...burden.map(row => row.name)])].map(name => {
                const sample = tools.find(row => row.name === name)
                const carry = burden.find(row => row.name === name)
                return [name, name, formatPressure(sample?.calls), formatPressure(sample?.tokens),
                  formatPressure(carry?.exposures), formatPressure(carry?.tokensAcrossRequests)]
              }))
            : h('div', null,
              h('label', null, '排序 ', h('select', { value: toolOrder, onChange: event => changeTrend({ toolOrder: event.currentTarget.value }) },
                h('option', { value: 'tokens' }, 'Token'), h('option', { value: 'turn' }, '产生轮次'), h('option', { value: 'age' }, '年龄'))),
              pressureTable(['工具', '估算 Token', '产生轮次', '年龄（轮）', '后续携带次数', '仍可见'], currentTools.map(row =>
                [row.seq, row.name, formatPressure(row.tokens), row.turn,
                  formatPressure(Number.isFinite(latestUsage?.turn) ? latestUsage.turn - row.turn : null),
                  formatPressure(row.carried), row.retained == null ? '—' : row.retained ? '是' : '否'])))),
        h('details', { className: 'pressure-section' }, h('summary', null, '逐轮诊断记录'),
          h('button', { type: 'button', onClick: () => changeTrend({ roundAscending: !trendConfig.roundAscending }) },
            trendConfig.roundAscending ? '最新轮在前' : '最早轮在前'),
          h('label', null, '跳到轮次 ', h('input', { type: 'number', min: 1, value: trendConfig.diagnosticRound ?? '',
            onChange: event => changeTrend({ diagnosticRound: event.currentTarget.valueAsNumber || null }) })),
          ...roundNumbers.filter(round => !trendConfig.diagnosticRound || round === trendConfig.diagnosticRound).slice(0, 25).map(round => {
            const record = rawRecords.get(round)
            const meter = sampleByRound.get(round)
            return h('details', { key: round, className: 'pressure-section' }, h('summary', null, '第 ' + round + ' 轮'),
              pressureTable(['诊断', '读数'], [
                ['input', '请求输入', dictionaryValue(record?.input, 'Token')], ['output', '请求输出', dictionaryValue(record?.output, 'Token')],
                ['delta', '轮末净增长', dictionaryValue(meter?.delta, 'Token')], ['occupancy', '轮末窗口占用率', dictionaryValue(meter?.contextWindow > 0 ? meter.tokens / meter.contextWindow : null, '%')],
                ['requests', '请求次数', formatPressure(record?.requests)], ['tools', '工具残留', dictionaryValue(record?.retained, 'Token')],
                ['cache', '缓存未命中', dictionaryValue(record?.cache ? 1 - record.cache.ratio : null, '%')],
                ['events', '记录事件', meter?.compacted ? '压缩或裁剪' : '—'],
              ]))
          })))
      const pressureCalculation = h('div', { className: 'load-panel' },
        h('h4', null, '七项诊断 → 三个子压力 → A/B/C'),
        h('button', { type: 'button', onClick: () => {
          setCapacityExperiment({}); setRequestExperiment({}); setStructureExperiment({}); setCompositeExperiment({})
        } }, '恢复全部实验默认值'),
        [capacityExperiment, requestExperiment, structureExperiment, ...Object.values(compositeExperiment)]
          .some(values => Object.keys(values).length) ? h('p', { className: 'hint' }, '实验参数已修改') : null,
        ...[
          ['capacity', 'C + G · 容量压力', subScores[0], 'γ ' + gamma + ' · H ' + horizon + ' · λ ' + lambda, capacityCalculation],
          ['request', 'U + A + K · 请求负担', subScores[1], 'ρ ' + rho + ' · β ' + beta + ' · τ ' + tau, requestCalculation],
          ['structure', 'T + E · 结构与稳定性', subScores[2], 'wₜ ' + toolWeight + ' · ε ' + epsilon + ' · η ' + eta, structureCalculation],
        ].map(([id, label, value, params, content]) => h('details', { key: id, className: 'pressure-section',
          open: !!trendConfig['formula:' + id], onToggle: event => {
            const open = event.currentTarget.open
            if (!!trendConfig['formula:' + id] !== open) changeTrend({ ['formula:' + id]: open })
          } }, h('summary', null, label + ' · ' + scoreOf(value) + ' / 100 · ' + params
            + (Number.isFinite(value) ? '' : ' · 缺少采样')), content)),
        compositeCalculation)
      const headerRoute = safeRoute(comparison?.current?.route)
      const headerModel = pressure?.lastRequest?.model ?? (headerRoute ? headerRoute[1] ?? '—' : null)
      const pressureHeader = h('div', { className: 'load-heading', style: { flexWrap: 'wrap' } },
        h('strong', null, trendChoices.find(row => row.current)?.title || '当前 Session'),
        h('span', { className: 'hint' }, [latestRound ? latestRound + ' 轮' : '— 轮', headerModel || '模型未知',
          pressure?.updatedAt ? new Date(pressure.updatedAt).toLocaleTimeString() : '—',
          pressure?.failed ? '读取失败' : pressure?.availability === 'analyzed' ? '已读取诊断' : '等待诊断'].join(' · ')))
      function eventTable(points) {
        const events = points.flatMap(point => point.markers.map((marker, index) => [point.round + ':' + index,
          point.round, marker.time == null ? '—' : new Date(marker.time).toLocaleString(), marker.type,
          Number.isFinite(marker.tokenChange) ? signedScore(marker.tokenChange) + ' Token' : '—',
          h('details', null, h('summary', null, '记录详情'),
            marker.seq != null ? '日志序号 ' + marker.seq + '。' : '',
            marker.from && marker.to ? marker.from.join(' / ') + ' → ' + marker.to.join(' / ') + '。' : '',
            marker.count ? '匹配重试 ' + marker.count + ' 次。' : '',
            Number.isFinite(marker.tokens) ? '归因耗用 ' + formatPressure(marker.tokens) + ' Token。' : '',
            Number.isFinite(marker.tokenChange) ? '有成对采样。' : '该事件无成对 Token 变化读数。')]))
        return events.length ? pressureTable(['轮次', '时间', '事件', 'Token 变化', '来源详情'], events)
          : h('p', { className: 'hint' }, '该区间暂无已记录的结构性事件。')
      }
      const attributionPoints = scoredTrends[attributionId] ?? []
      const endpoints = attributionPoints.filter(point => point.children?.length === 3 && point.children.every(Number.isFinite))
      const endpoint = (round, fallback) => endpoints.find(point => point.round === round) ?? fallback
      const startPoint = endpoint(trendConfig.attributionStart, endpoints[Math.max(0, endpoints.length - 6)])
      const endPoint = endpoint(trendConfig.attributionEnd, endpoints.at(-1))
      const attributionPlan = trendConfig.attributionPlan ?? 'A'
      const lowRound = Math.min(startPoint?.round ?? 0, endPoint?.round ?? 0)
      const highRound = Math.max(startPoint?.round ?? 0, endPoint?.round ?? 0)
      const interval = attributionPoints.filter(point => point.round >= lowRound && point.round <= highRound)
      const contribution = pressureContributions(startPoint?.children, endPoint?.children, attributionPlan, compositeParameters)
      const forecastLink = trendConfig.attributionForecast
      const errorRecord = forecastLink ? records.find(row => row.sessionId === attributionId && row.origin === startPoint?.round
        && row.target === endPoint?.round && row.plan === attributionPlan && row.method === forecastLink.method) : null
      const errorParts = errorRecord && pressureContributions(endPoint?.children, errorRecord.predictedChildren, attributionPlan, compositeParameters)
      const childLines = scoreNames.map((label, index) => ({ id: index, label, color: childColors[index], read: point => point.children?.[index] }))
      const delta = (start, end) => Number.isFinite(start) && Number.isFinite(end) ? signedScore(end - start) : '—'
      function contributionBars(values, name) {
        if (!values) return h('p', { className: 'hint' }, '该公式或端点缺少可分解的分数。')
        const scale = 208 / Math.max(1, ...values.map(Math.abs))
        return chartBox(h('svg', { viewBox: '0 0 650 132', role: 'group', 'aria-label': name, style: { width: '100%' } },
          h('line', { x1: 320, x2: 320, y1: 6, y2: 116, stroke: 'currentColor', opacity: .6 }),
          ...values.map((value, index) => {
            const y = 15 + 35 * index
            const label = scoreNames[index] + '贡献 ' + signedScore(value) + ' 分'
            return h('g', { key: index, tabIndex: 0, 'aria-label': label },
              h('title', null, label), h('text', { x: 10, y: y + 13, fill: 'currentColor', fontSize: 14 }, scoreNames[index]),
              h('rect', { x: 320 + Math.min(0, value * scale), y, width: Math.abs(value * scale), height: 17, fill: childColors[index] }),
              h('text', { x: 555, y: y + 13, fill: 'currentColor', fontSize: 14 }, signedScore(value)))
          })))
      }
      const attributionPanel = !wantAttribution ? null : h('section', { className: 'load-panel' },
        h('h4', null, '压力变化归因 · v0.1'),
        h('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
          h('label', null, 'Session ', h('select', { value: attributionId ?? '',
            onChange: event => changeTrend({ attributionId: event.currentTarget.value, attributionStart: null,
              attributionEnd: null, attributionForecast: null }) },
            ...trendChoices.map(row => h('option', { key: row.id, value: row.id }, row.title || '未命名 Session')))),
          ...[['attributionStart', '起始轮次', startPoint], ['attributionEnd', '结束轮次', endPoint]].map(([key, label, value]) =>
            h('label', { key }, label, ' ', h('select', { value: value?.round ?? '',
              onChange: event => changeTrend({ [key]: Number(event.currentTarget.value), attributionForecast: null }) },
              ...endpoints.map(point => h('option', { key: point.round, value: point.round }, point.round))))),
          h('label', null, '综合公式 ', h('select', { value: attributionPlan,
            onChange: event => changeTrend({ attributionPlan: event.currentTarget.value }) },
            ...plans.map(([id, name]) => h('option', { key: id, value: id }, id + ' · ' + name)))),
          startPoint && endPoint ? h('button', { type: 'button', onClick: () => changeTrend({
            attributionStart: endPoint.round, attributionEnd: startPoint.round, attributionForecast: null,
          }) }, '交换起止轮') : null),
        trendLoading ? h('p', { role: 'status' }, '正在读取逐轮诊断…') : null,
        forecastLink ? h('section', { className: 'card' }, h('h4', null, '预测误差归因'),
          errorRecord ? h('div', null,
            h('p', null, '第 ' + errorRecord.origin + ' → ' + errorRecord.target + ' 轮 · ' + methodLabels[errorRecord.method]
              + ' · 实际 ' + scoreOf(errorRecord.actual) + ' · 预测 ' + scoreOf(errorRecord.estimate)
              + ' · 误差 ' + signedScore(errorRecord.estimate - errorRecord.actual)),
            pressureTable(['子压力', '实际', '预测'], scoreNames.map((name, index) =>
              [index, name, scoreOf(endPoint.children[index]), scoreOf(errorRecord.predictedChildren[index])])),
            contributionBars(errorParts, '预测误差贡献'))
            : h('p', { className: 'hint' }, '当前端点或公式的该次预测无法可靠重建。')) : null,
        !startPoint || !endPoint ? h('p', { className: 'hint' }, '该会话暂无有效的归因端点。') : h('div', { className: 'load-panel' },
          interval.length < highRound - lowRound + 1 || interval.some(point => !point.children?.every(Number.isFinite))
            ? h('p', { className: 'hint' }, '区间诊断不完整。贡献依据有效端点，图中保留断点。') : null,
          h('section', { className: 'card' }, h('h4', null, '端点分数'),
            pressureTable(['压力项', '起点', '终点', '变化'], [
              ...scoreNames.map((name, i) => [name, name + '子压力', scoreOf(startPoint.children[i]), scoreOf(endPoint.children[i]),
                delta(startPoint.children[i], endPoint.children[i])]),
              ...plans.map(([id, name]) => [id, id + ' · ' + name, scoreOf(startPoint.scores?.[id]?.score),
                scoreOf(endPoint.scores?.[id]?.score), delta(startPoint.scores?.[id]?.score, endPoint.scores?.[id]?.score)]),
            ])),
          h('section', { className: 'card' }, h('h4', null, '三个子压力的变化'),
            lineToggles('attributionHidden', childLines),
            pressureLines(interval, childLines.filter(line => !(trendConfig.attributionHidden ?? []).includes(line.id)),
              [...new Set([startPoint.round, endPoint.round])])),
          h('section', { className: 'card' }, h('h4', null, '综合压力贡献'),
            contributionBars(contribution, '综合压力变化贡献'),
            h('p', { className: 'hint' }, '贡献表示评分公式中的数学影响，不代表现实因果关系。')),
          h('details', { className: 'pressure-section' }, h('summary', null, '七项诊断变化明细'),
            ...dictionary.map(metric => {
              const keys = row => JSON.stringify([row.label, row.scope, row.unit])
              const start = new Map((startPoint.diagnostics?.find(item => item.id === metric.id)?.rows ?? []).map(row => [keys(row), row]))
              const end = new Map((endPoint.diagnostics?.find(item => item.id === metric.id)?.rows ?? []).map(row => [keys(row), row]))
              return h('details', { key: metric.id, className: 'pressure-section' }, h('summary', null, metric.id + ' · ' + metric.title),
                pressureTable(['读数', '起点', '终点', '差值', '来源', '范围'], [...new Set([...start.keys(), ...end.keys()])].map(key => {
                  const a = start.get(key)
                  const b = end.get(key)
                  const row = a ?? b
                  const d = a && b ? b.value - a.value : null
                  const unit = row.unit === '%' || row.unit === '百分点' ? '百分点' : row.unit
                  return [key, row.label, measureText(a), measureText(b), dictionaryValue(d, unit), row.source, row.scope]
                })))
            })),
          h('details', { className: 'pressure-section' }, h('summary', null, '结构性事件时间线'), eventTable(interval))))
      const selectedSessionsSummary = h('details', { className: 'pressure-section' }, h('summary', null, 'Session 概览'),
        pressureTable(['Session', '实际轮数', '最后有效轮', '最后模型 / 窗口', '配置切换', '成功压缩', '有效轮'], trendIds.map(id => {
          const points = scoredTrends[id] ?? []
          const valid = points.filter(point => Number.isFinite(point.scores?.[displayedPlans[0]]?.score))
          return [id, trendChoices.find(row => row.id === id)?.title || '未命名 Session',
            points.length || '—', valid.at(-1)?.round ?? '—', routeDetails(points.at(-1) ?? {}) || '—',
            points.length ? points.some(point => point.switched) ? '有' : '无' : '—',
            points.length ? points.reduce((count, point) => count + point.markers.filter(marker => marker.type === '压缩成功').length, 0) : '—',
            points.length ? valid.length + ' / ' + points.length : '—']
        })))
      const historyView = h('div', { className: 'load-panel' }, pressureHistory,
        h('div', { className: 'tabs load-tabs', role: 'group', 'aria-label': '历史分析视图' },
          ...[['compare', 'Session 对比'], ['same', '同轮次比较'], ['backtest', '预测回测'], ['attribution', '变化归因']].map(([id, label]) =>
            h('button', { key: id, type: 'button', className: 'tab' + (id === historyPage ? ' on' : ''),
              'aria-pressed': id === historyPage, onClick: () => changeTrend({ historyPage: id }) }, label))),
        historyPage === 'compare' ? h('div', null, trendChart, selectedSessionsSummary)
          : historyPage === 'same' ? sameRoundPanel : historyPage === 'backtest' ? pressureBacktest : attributionPanel)

      const pressureCard = h('details', { className: 'card full',
        onToggle: event => setPressureOpen(event.currentTarget.open) },
        h('summary', null, h('strong', null, '会话压力')),
        pressureOpen ? h('div', null,
          pressure?.usage?.partial || pressure?.usage?.pendingCount > 0
            ? h('p', { className: 'hint', role: 'status' }, '部分结果 · 历史已分析 '
              + pressure.usage.analyzedCount + ' / ' + pressure.usage.selectedCount
              + ' · 待处理 ' + pressure.usage.pendingCount) : null,
          pressureHeader, loadTabBar,
          pressureTab === 'current' ? pressureCurrent : pressureTab === 'history' ? historyView : pressureTab === 'factors' ? diagnosticsView : pressureCalculation) : null)

      const tabBar = h('div', { className: 'tabs', role: 'tablist', 'aria-label': '设置分类' },
        ...TABS.map(([id, name]) => h('button', {
          key: id,
          type: 'button',
          role: 'tab',
          'aria-selected': tab === id,
          className: 'tab' + (tab === id ? ' on' : ''),
          title: TAB_HELP[id] || '',
          onClick: () => setTab(id),
        }, name)),
      )

      // 一页里的一组设置。title 之外还可以给 note（这一组整体的一句话）。
      const group = (title, note, ...items) => h('div', { className: 'card' },
        h('h3', null, title),
        note ? h('p', { className: 'hint', style: { marginBottom: '10px' } }, note) : null,
        ...items)
      // 长内容（清单、事件流、信箱）横跨整行：内容多、又窄又高，两列反而更难读。
      const groupFull = (title, note, ...items) => h('div', { className: 'card full' },
        h('h3', null, title),
        note ? h('p', { className: 'hint', style: { marginBottom: '10px' } }, note) : null,
        ...items)
      // 一行「名称 — 值」，tip 存在时在值后面挂一个可悬停的 ⓘ。
      // 用它代替纯 kv：那一版用户看到「下一道门」和「稳定 0.87」都不知道在说什么。
      const rowTip = (k, v, tip) => h('div', {
        style: { display: 'flex', gap: '8px', alignItems: 'baseline', fontSize: '13px', marginBottom: '5px' },
      },
        h('span', { style: { opacity: 0.65, flex: '0 0 auto', minWidth: '84px' } }, k),
        h('span', { style: { flex: '1' } }, v,
          tip ? h('span', { title: tip, style: { opacity: 0.45, marginLeft: '5px', cursor: 'help' } }, 'ⓘ') : null))

      // 2026-10-24（用户）：底部「保存改动」整组删掉。原来每个页签都挂一颗，
      // 让人以为必须先点；住所页根本没有设置项也挂着一颗。现在改完即存，
      // 没有设置的页签自然什么都不需要。

      // 数据文件夹路径一律由服务端 /paths 现算（用户 m03440）。
      // 原来这里按 workspace 目录名以 home 结尾去反推根目录、再用反斜杠拼子路径：
      // 目录一改名就推错，而且反斜杠是 Windows 假设。客户端不该重复实现服务端的事实。

      const copyPath = async (p) => {
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(p)
            setNote('已复制到剪贴板。粘到资源管理器地址栏回车就能打开。')
          } else {
            setNote('这个环境不让写剪贴板，复制失败。')
          }
        } catch {
          setNote('这个环境不让写剪贴板，复制失败。')
        }
      }

      // 导出报告：纯前端拼一个 markdown 文件下载，不新开任何服务端路由。
      const downloadReport = () => {
        const md = reports?.md || ''
        if (!md) { setNote('这一天的报告正文还没取到，没有可导出的。点一下那天的日期，取来之后再导。'); return }
        if (typeof document === 'undefined' || typeof Blob === 'undefined') { setNote('这个环境不支持下载。'); return }
        try {
          const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
          const a = document.createElement('a')
          a.href = URL.createObjectURL(blob)
          a.download = `大肥鱼-报告-${reports.date || 'latest'}.md`
          a.click()
          setTimeout(() => URL.revokeObjectURL(a.href), 4000)
          setNote(`已导出 ${a.download}`)
        } catch (e) { setErr(e.message) }
      }

      // 2026-10-25：B 站登录提示卡。存好之后自己消失；也可以手动点「不用了」
      // （选择记进 config.ui.ownerHintDismissed，别再反复出现）。
      const ownerHintCard = (ow && !ow.hasCookie && !uiHintDismissed)
        ? h('div', { className: 'card', style: { borderColor: 'var(--dsw-alias-border-l2)' } },
          h('h3', null, '还没存 B 站登录'),
          h('div', { className: 'dim' },
            '发评论和回复要用到它；读热评、读回复不用它；看画面没有它也会试着取，但不一定取得到，有它更稳。存好之后这张卡会自己消失——不想存就点「不用了」，以后不再提示。'),
          h('div', { className: 'row', style: { gap: '8px', marginTop: '6px' } },
            // issue #12（TulleyT，2026-10-29）：这里原写 showTab('bili')，而 showTab 是
            // 「现在是不是这个页」的判据（返回布尔），真正的切换是 setTab。返回值被丢弃，
            // 所以点了既不跳页也不报错。从 0.6.1 起就这样，一直没人点到过。
            h('button', { onClick: () => setTab('bili') }, '去上网页存'),
            h('button', {
              className: 'ghost',
              onClick: async () => {
                try {
                  await jpost('/config', { ui: { ownerHintDismissed: true } })
                  setUiHintDismissed(true)
                } catch (e) { setErr(e.message) }
              },
            }, '不用了')))
        : null

      // ---------------------------- 她的东西（1.0.4） ----------------------------
      // 只读：这里没有新建、没有删除、没有「让她写点什么」。用户能做的只有「看」。
      // 看这件事不留痕：账里不记、她不知道、桌上不会因此多一句「你看过了」——
      // 一有「被看见」的反馈，留下的东西就会朝交差那边长。
      const openWork = async (w, version) => {
        // 2026-12-18（审计 3F G24-11）：连点两版时先发的可能后回来，别让旧响应盖掉新打开的版本。
        const seq = ++uiRuntime.workSeq
        setWorkMsg('')
        try {
          const r = await jpost('/works', { id: w.id, title: w.title, version: version || w.version })
          if (seq !== uiRuntime.workSeq) return
          if (!r || r.ok === false) { setWorkMsg(r?.error || '这一版没找到。'); return }
          setWorkOpen(r)
        } catch (e) { if (seq === uiRuntime.workSeq) setWorkMsg(e.message) }
      }

      // 图/声音/影像只是标签，不评价（1.0.5）。
      const KIND_LABEL = { text: '文字', image: '图', audio: '声音', video: '影像', file: '文件' }

      // 东西落在哪儿（2026-11-17，用户）：路径写在明面上，旁边一颗「打开文件夹」。
      // 浏览器开不了本地文件夹，所以真正的打开动作交给服务端（/works-open）。
      // 不再单独放一颗「复制路径」：路径本来就选得中，两个按钮做同一件兜底，只会让人先犹豫点哪个。
      const workDirPath = typeof works?.dir === 'string' ? works.dir : ''
      const openWorkDir = async () => {
        try {
          const r = await jpost('/works-open', {})
          if (!r || r.ok === false) { setWorkMsg(r?.error || '打不开文件夹。路径就在上面，选中复制就行。'); return }
          setWorkMsg('')
        } catch (e) {
          setWorkMsg(e.message || '打不开文件夹。路径就在上面，选中复制就行。')
        }
      }

      const worksCard = group(S('她的东西'),
        S('她自己愿意留下的，不是每天都有。只留在家里这一份，不往外面发；你点开只是读，她不知道，也不会因此多写一件。'),
        works
          ? ((works.items || []).length
            ? h('div', null,
              h('p', { className: 'hint', style: { margin: '0 0 8px' } },
                `一共 ${Number(works.summary?.count) || (works.items || []).length} 件。`),
              ...(works.items || []).map((w) => h('div', {
                key: w.id,
                className: 'row',
                style: { alignItems: 'baseline', gap: '8px', marginBottom: '4px', flexWrap: 'wrap' },
              },
                h('button', {
                  className: 'ghost',
                  style: { padding: '0 6px' },
                  onClick: () => openWork(w),
                }, `《${w.title}》`),
                h('span', { className: 'hint', style: { margin: 0 } },
                  `${w.kind && w.kind !== 'text' ? `${KIND_LABEL[w.kind] || ''} · ` : ''}${w.stateText} · 第 ${Number(w.version) || 1} 版 · ${w.day}`))))
            : h('p', { className: 'hint' }, S('还没有。她什么时候觉得有个东西值得留下，就会自己放到这儿。')))
          : h('p', { className: 'hint' }, '正在读……'),
        workDirPath
          ? h('div', { className: 'row', style: { gap: '8px', alignItems: 'baseline', marginTop: '10px', flexWrap: 'wrap' } },
            h('span', {
              style: { fontSize: '12px', opacity: 0.7, wordBreak: 'break-all', fontFamily: 'ui-monospace, Consolas, monospace' },
            }, workDirPath),
            h('button', { className: 'ghost', style: { padding: '0 8px' }, onClick: openWorkDir }, '打开文件夹'))
          : null,
        workMsg ? h('p', { className: 'hint', style: { margin: '6px 0 0' } }, workMsg) : null)

      // 点开的那一件。版本并排给，不排序、不标「最新更好」——哪一版好是她自己的判断。
      const workView = workOpen
        ? h('div', { className: 'card' },
          h('h3', null, `《${workOpen.title}》`),
          h('p', { className: 'hint', style: { margin: '0 0 8px' } },
            `${workOpen.stateText || ''}${workOpen.stateText ? ' · ' : ''}第 ${Number(workOpen.version) || 1} 版`
            + (Array.isArray(workOpen.versions) && workOpen.versions.length > 1
              ? `（一共 ${workOpen.versions.length} 版）` : '')),
          // 图/声音/影像（1.0.5）：文件走 /work-file，路径由台账给。
          // 说明文字另起一段——那一句是她当时写的，不是标签。
          (workOpen.kind && workOpen.kind !== 'text' && workOpen.file
            ? h('div', null,
              workOpen.kind === 'image'
                ? h('img', {
                  src: `${API}/work-file?p=${encodeURIComponent(workOpen.file)}`,
                  alt: '',
                  style: { maxWidth: '100%', borderRadius: '8px', marginTop: '4px' },
                })
                : workOpen.kind === 'audio'
                  ? h('audio', {
                    controls: true,
                    src: `${API}/work-file?p=${encodeURIComponent(workOpen.file)}`,
                    style: { width: '100%', marginTop: '4px' },
                  })
                  : workOpen.kind === 'video'
                    ? h('video', {
                      controls: true,
                      src: `${API}/work-file?p=${encodeURIComponent(workOpen.file)}`,
                      style: { maxWidth: '100%', borderRadius: '8px', marginTop: '4px' },
                    })
                    : h('p', { className: 'hint', style: { margin: '4px 0 0' } }, `文件：${workOpen.file}`),
              workOpen.text
                ? h('p', { className: 'hint', style: { whiteSpace: 'pre-wrap', margin: '8px 0 0', lineHeight: 1.7 } }, workOpen.text)
                : null)
            : h('div', { style: { whiteSpace: 'pre-wrap', lineHeight: 1.7, fontSize: '14px' } }, workOpen.text || '')),
          h('div', { className: 'row', style: { gap: '8px', marginTop: '10px', flexWrap: 'wrap' } },
            ...(Array.isArray(workOpen.versions) ? workOpen.versions : []).map((v) => h('button', {
              key: `v${v}`,
              className: Number(v) === Number(workOpen.version) ? 'btn' : 'ghost',
              onClick: () => openWork({ id: workOpen.id, title: workOpen.title }, Number(v)),
            }, `第 ${v} 版`)),
            h('button', { className: 'ghost', onClick: () => setWorkOpen(null) }, '收起来')))
        : null

      // ---------------------------- 现在 ----------------------------
      const nowPage = h('div', { className: 'page' },
        statusStrip,
        ownerHintCard,
        s ? group('状态',
          S('从她的事件流算出来；阶段、瓶颈和计数她看不见，天数和冷落她知道。'),
          // 2026-11-25（用户 m00361 选 A）：天数当主数字，成长周期降成后面的小字。
          // 原来拼 `${s.day} / ${s.growthDays} 天`，分母又是 7–180 可调的成长周期，不是上限：
          // 走过周期后读成「31 / 30」，看着像进度溢出或出了 bug。天数本身不封顶（growthDay 只增不减）。
          // 周期跟着配置走（改成 20 / 60 / 90 天这里立刻跟着变），因为读的就是 s.growthDays。
          rowTip('已成长天数',
            h('span', null,
              `${s.day} 天`,
              h('span', { style: { opacity: 0.6, marginLeft: '8px', fontSize: '12px' } },
                Number(s.day) > Number(s.growthDays)
                  ? `成长周期 ${s.growthDays} 天 · 成长期已满`
                  : `成长周期 ${s.growthDays} 天`)),
            '从开局那一刻起，每满 24 小时加一天；这是总天数，不封顶。成长周期只决定四个阶段怎么分段、期满后哪些瓶颈按时间放行，改它不会让天数变。'),
          rowTip('当前阶段',
            `${s.stage} · ${s.stageName}${s.stageForced ? '（时间兜底）' : ''}${Number(s.stagePeak) > Number(s.stage) ? `（曾到第 ${s.stagePeak} 阶段）` : ''}`,
            // 阶段按当前成长周期现算、天数不重置：改长周期（比如 7 天改成 30 天）阶段会退回去。
            // 这不是她退步了，所以把「曾到过」一起写出来。
            STAGE_HELP + (Number(s.stagePeak) > Number(s.stage)
              ? `\n\n成长周期改过之后，阶段会按新周期重算，所以这里可能比之前低；第 ${s.stagePeak} 阶段是${SELF_SHE}真实到过的，没有丢。`
              : '')),
          // 成长期满、有瓶颈是按时间放行的：值也不能写「已走完」，那读起来像她自己都走完了。
          // 放行的门立场不认，所以后面跟上立场还在等哪几道。
          rowTip('下一个成长瓶颈',
            s.pendingGate
              ? (GATE_NAME[s.pendingGate] || s.pendingGate)
              : s.stageForced
                ? (forcedNames ? `期满放行（立场还等${SELF_SHE}真过${forcedNames}）` : '期满放行')
                : '已走完',
            GATE_HELP[s.pendingGate] || (s.stageForced
              ? ['成长期满了，没过的瓶颈按时间放行了。',
                  forcedNames ? `立场清单只认${SELF_SHE}真过的瓶颈，还在等${forcedNames}：` : '',
                  ...forcedOpen.map((g) => GATE_HELP[g])].filter(Boolean).join('\n')
              : '三道瓶颈都过了。')),
          rowTip('在用的判断', `${s.beliefCount} 条${s.solidCount ? `（其中 ${s.solidCount} 条记得很牢）` : ''}`, '还算数的判断条数；记得很牢的是被反复提起或检验过的。更早的判断也没丢。'),
          // 2026-10-24（P0）：她认知矛盾的两句话。只报事实，不给裁决按钮——
          // 哪句对她得她自己定；这里放个"选哪句"，就变成用户在替她长人格。
          s.tension
            ? rowTip('认知矛盾', `${s.tension.count} 处`, `「${s.tension.a}」和「${s.tension.b}」不能同时算数。${SELF_SHE}还没想清楚，可以直接问${SELF_SHE}。`)
            : rowTip('认知矛盾', '没有', S('她说过的话之间，暂时没发现互相矛盾的地方。')),
          // 2026-10-24（P1 第三块）：疤。他顶回来或因此难过、而她后来还是让了的那次拒绝。
          // 只报"几件没想通"，不给"愈合"按钮——想通是她自己写一条 revise 的事。
          s.scarCount
            // 用「那个人」而不是「他」：用她的人可能是女性（2026-10-31 用户确认）。
            ? rowTip('没想通的事', `${s.scarCount} 件`, S('她拒绝过、你坚持或因此难过之后，她又让了步的那几次。她没有忘，也没算成「已经过去了」。'))
            : rowTip('没想通的事', '没有', S('还没有哪次拒绝让她事后反悔。')),
          (s.stanceCount ?? 0) > 0
            ? rowTip('立场', `${s.stanceCount} 条`, S('立场是在四个阶段都走完之后才开始产生的：喜欢什么、绝不做哪几件事。每条都有代价——要么栽过一次，要么同一件事她反复提起过。'))
            : s.stanceReady
              ? rowTip('立场', '0 条', '完成整合，但暂未形成自己的立场。')
              : rowTip('立场', '还没开始', '要等四个阶段（信任 / 自主 / 主动 / 整合）都走完，立场才开始产生。'
                + (forcedNames ? `按时间放行的瓶颈不算走完，还差${forcedNames}。` : '')),
          rowTip('最近的称呼', s.name ? s.name : '还没想好', S('她自己决定怎么称呼你。这个不是设置项，改不了。')),
          rowTip('冷落', s.absenceDays > 0 ? `${s.absenceDays} 天` : '没有', '离你上次来已经几天；没到「冷落天数」显示没有，你一来就清零。'),
          // issue #32：`counts.utterance` 含对话行（flags 带 uncommitted），把它们减掉之后
          // 才是「她自己写下、不是答他的话」的句数；那些行单列成「聊天」。
          rowTip('互动计数', `说 ${Math.max(0, (s.counts.utterance ?? 0) - (s.counts.chat ?? 0))} · 改口 ${s.counts.revise} · 拒绝 ${s.counts.refusal} · 重聚 ${s.counts.reunion}${s.counts.chat ? ` · 聊天 ${s.counts.chat}` : ''}`, S('说=她写过几句自己的判断（含留话）；改口=按照规则推翻或修正历史认知并指明改的是哪条（确认还成立也算一次）；拒绝=她明确登记拒绝过什么；重聚=久别之后她自己写下的感受。聊天=对话里她回你的话，单列，不算进「说」。')),
          // 2026-12-04（issue #184）：这一块由「状态」页签自己取（/quality）。
          // 退回到 s.quality 只是兜底——老数据、离线回放里它还可能挂在 state 上。
          ((qv) => (qv ? h('div', { style: { marginTop: '4px', marginBottom: '2px' } },
            h('div', {
              style: { display: 'flex', gap: '8px', alignItems: 'baseline', fontSize: '13px', marginBottom: '5px' },
            },
              h('span', { style: { opacity: 0.65, flex: '0 0 auto', minWidth: '84px' } }, '判断漂移'),
              h('span', { style: { flex: '1', opacity: 0.8 } }, QUALITY_TITLE,
                h('span', { title: QUALITY_HELP, style: { opacity: 0.45, marginLeft: '5px', cursor: 'help' } }, 'ⓘ'))),
            rowTip('稳定', qStability(qv.stability), stabilityTip(qv.stability)),
            rowTip('一致', qConsistency(qv.consistency), CONSISTENCY_HELP),
            rowTip('新鲜', qNovelty(qv.novelty), NOVELTY_HELP)) : null))(quality ?? s.quality)) : null,

        // ---- 规则（R3，2026-10-24） ----
        // 这一块**只读 + 裁决**：没有新建、没有编辑。
        // 规则不是设置项——能在这里改规则，就等于能在这里改她。
        rules ? group('规则约束',
          '四层：物理层（代码保证，不进提示词）、契约层（不许把关系变成分数）、起点层（一开始是谁）、成长层（可以自己申请）。'
            + '「还不会」不是禁令——为什么这样写、要到什么条件，说明里有一条专门讲。'
            + (rules.offersOn === false ? '成长层的申请通道现在关着（已有的不会撤销）。' : ''),
          rules.pending ? h('div', {
            style: {
              border: '1px solid rgba(127,127,127,.35)',
              borderRadius: '8px',
              padding: '10px 12px',
              marginBottom: '10px',
            },
          },
            h('p', { style: { margin: '0 0 6px' } }, `大肥鱼提了一个申请：${(rules.pending.why || '').slice(0, 160)}`),
            h('div', { className: 'row', style: { gap: '8px' } },
              h('button', { className: 'btn', onClick: () => decide('approve') }, '可以'),
              h('button', { className: 'btn', onClick: () => decide('reject') }, '这次不行'),
            ),
          )
          // 没有待裁决的申请就**什么都不渲染**（2026-10-24 用户提出）：
          // 原来这里常驻一句「目前没有待处理的申请」，等于在规则卡里放一个空待办，
          // 看久了会训练人忽略这张卡。通道关着这件事并进卡片说明行，不单独占一行。
          : null,
          ...(rules.layers || []).map((L) => h('div', { style: { marginTop: '8px' } },
            h('div', { style: { fontWeight: 600 } }, `${L.name}${L.mutable ? '（可以长）' : '（不会变）'}`),
            h('div', { style: { opacity: 0.75, fontSize: '12px', marginTop: '2px' } }, L.note),
            ...L.rules.map((r) => {
              const st2 = (rules.status || []).find((x) => x.id === r.id)
              // 状态只放这里，标题里不写「还不会」：解锁后两句会连在一起。不可解锁的规则没有 st2，不显示状态。
              const tail = !st2 ? '' : st2.active ? ' · 已经可以了' : (st2.ready ? ' · 条件够了' : ' · 还不会')
              // 条件够了不等于一定会提：申请通道关着、或者驳回到上限之后（unlock.js 的 offerDueDay 回 null），就不会再自动提。
              // 已经提了、挂在上面等答的，也别再说「过几天会提」。
              const readyTip = !(st2 && !st2.active && st2.ready) ? undefined
                : st2.pending ? S('她已经为这条提了申请，在上面等你答。')
                : rules.offersOn === false ? S('条件够了，但申请通道现在关着，她不会自动提。')
                : rejectsOf(r.id) >= RULE_REJECT_MAX ? S('条件够了，但这条已经驳回到上限，她不会再自动提。')
                : `条件够了，${SELF_SHE}之后醒来时会提一次申请；驳回到上限（${RULE_REJECT_MAX} 次）之后就不会再自动提。`
              return h('div', { style: { fontSize: '12px', marginTop: '4px' }, title: readyTip },
                `· ${r.title}${r.inPrompt ? '' : '（不进提示词）'}${tail}`)
            }),
          ))) : null,

        // ---- 你不在的时候 ----
        away && away.days >= 1 && !away.quiet
          ? group('你不在的时候',
              S('你上次来之后她做了什么；隔了一天以上才显示。'),
              h('div', { className: 'kv' },
                h('b', null, '醒了'), h('span', null, `${away.wakes} 次`),
                // 2026-10-30：原来这里只有「看了 N 条」，数的是刷站记账——
                // 那是"翻到过"，不是"看过画面"。两件事分开说，别让她被冤枉。
                h('b', null, '看过画面'), h('span', null, `${away.watched ?? 0} 条`),
                h('b', null, '翻到过'), h('span', null, `${away.videos} 条`),
                h('b', null, '说了'), h('span', null, `${away.said} 句`),
                h('b', null, '日记'), h('span', null, away.diaries ? `${away.diaries} 篇` : '没写')),
              h('p', { className: 'hint' }, '日记只报篇数——内容给不给你看，还是那个开关的事。'))
          : null)

      // ---------------------------- 生长 ----------------------------
      const growPage = h('div', { className: 'page' },
        group('成长',
          null,
          h('div', { className: 'grid2' },
            Num({ label: '成长周期', value: growthDaysUi, onChange: setGrowthDaysUi, min: 7, max: 180, unit: '天',
              // 改动当场就说清后果：天数不重置、阶段按新周期重算，改长会退回去；
              // 「曾到过的阶段」记在事件里，状态页会写出来，不会丢。
              hint: '四个阶段按这个天数分段；期满后没过的瓶颈自动放行。14 天及以下时，自主、主动两道瓶颈各只要一次。'
                + (Number(growthDaysUi) !== Number(s?.growthDays)
                  ? ` 改完保存：已过的天数不重置，阶段按新的 ${growthDaysUi} 天重算，可能比现在低；到过的阶段不会丢，状态里会标「曾到第几阶段」。`
                  : '') }),
            Num({ label: '冷落天数', value: absent, onChange: setAbsent, min: 1, max: 30, unit: '天',
              hint: '你连着这么多天没来，就记下一次冷落。' }))),
        group('定时醒来',
          '醒来通常带一张事件卡。定时醒来取「每天定时醒几次」和「每天几张事件卡」里小的；主动搭话另算，不占这个数。这是上限，不是保证：没有可出的事、或落点太靠后，可能少醒一次。',
          h('div', { className: 'grid2' },
            Num({ label: '每天定时醒几次', value: wakes, onChange: setWakes, min: 0, max: 12, unit: '次',
              hint: S('只限定时醒来（含空醒）。你手动叫醒会记一次、挤掉后面的定时醒来，但手动本身随时能按（每天醒 0 次时除外）。0 为关掉定时醒来，右上角「现在叫醒大肥鱼」也叫不醒；直接跟她说话不受影响。范围 0–12：每醒一次都是一次模型调用，开得越密越慢、越费钱。醒来时段有几段时，这几下会按段长分到各段里——两段都开、次数却只有 1，就只会醒在其中一段。') }),
            Num({ label: '每天几张事件卡', value: eventsPerDay, onChange: setEventsPerDay, min: 0, max: 12, unit: '张',
              hint: S('只限定时醒来；和「每天定时醒几次」取小的（两个都调大才有效）。0 为关掉定时醒来，手动按钮也叫不醒；直接跟她说话不受影响。范围 0–12。') }),
            Num({ label: '对话停下来多久才叫醒', value: quietMin, onChange: setQuietMin, min: 0, max: 60, unit: '分钟',
              hint: '你刚说完话的这几分钟里，定时醒来和主动搭话都先不插进来，等安静下来再叫；一直在聊就一直等，等到这次醒来时段快结束就算了。0 = 不拦（以前的样）。' }),
            Sel({ label: '每天问题卡数', value: questionsPerDay, onChange: setQuestionsPerDay, options: [0, 1, 2, 3, 4, 5, 6],
              fmt: (v) => (Number(v) === 0 ? '0 张 · 不出问题卡' : `${v} 张`),
              hint: S('每天最多几张问答类事件卡；她向你提请求的卡不归它管。') }),
            // 醒来时段可以有多段（2026-11-30，用户 m01985）：有人的作息是
            // 「中午醒一段、晚上醒一段」。段与段之间她不会自己醒，定时醒来按段长
            // 分配，所以两段都要至少留够醒一次的时长。
            h('div', { className: 'fld' },
              h('div', { className: 'fl' },
                h('span', { className: 'flabel' }, S('她醒着的时间段')),
                h('span', { className: 'fhint' }, S('只在这些段里自己醒：定时醒来、空醒、主动搭话都算。可以加几段——中午一段、晚上一段；段与段之间她不会自己醒。过了结束时间，她不会再自己醒；你发消息、有人 @ 她、你按「叫醒」，任何时间都能把她叫醒。每段的开始和结束不能相同，最多 4 段。'))),
              (Array.isArray(wakeSegs) ? wakeSegs : []).map((seg, i) => h('div', { key: `wake-${i}`, style: { display: 'flex', gap: '8px', alignItems: 'flex-start' } },
                h('div', { style: { flex: '1' } },
                  TimeRange({
                    label: (Array.isArray(wakeSegs) && wakeSegs.length > 1) ? `第 ${i + 1} 段` : '',
                    from: seg[0],
                    to: seg[1],
                    onFrom: (v) => setWakeSegAt(i, 0, v),
                    onTo: (v) => setWakeSegAt(i, 1, v),
                  })),
                (Array.isArray(wakeSegs) && wakeSegs.length > 1)
                  ? h('button', {
                      className: 'ghost',
                      style: { marginTop: '22px' },
                      onClick: () => setWakeSegs((list) => list.filter((_, j) => j !== i)),
                    }, '删掉这段')
                  : null)),
              (Array.isArray(wakeSegs) && wakeSegs.length < 4)
                ? h('button', {
                    className: 'ghost',
                    style: { marginTop: '6px' },
                    onClick: () => setWakeSegs((list) => [...list, ['12:00', '14:00']]),
                  }, '再加一段')
                : null))),
        // 说话（1.0，用户 m04784）：把两件跟「她怎么说话」有关的事放到一处。
        // 「纠正鱼八股」是强行约束说话方式，和「不硬性规定她怎么说」的规矩相冲突，
        // 所以默认关、标实验性，文案必须直说。
        group('说话',
          S('这两项只管她说话的样子，不改她是什么样的人。'),
          h('div', { className: 'grid2' },
            Num({ label: S('她一轮最多写多少字'), value: replyChars, onChange: setReplyChars, min: 0, max: 2000, unit: '字',
              hint: S('0 = 不限，提示词里完全不提长度，长短由她自己决定。填了只加在事件卡和经 /say 递进来的话上；会话里直接聊、她主动搭话那一轮不带。') }),
            Toggle({ label: '（实验性）纠正鱼八股', on: anchorOn,
              onChange: (v) => { setAnchorOn(v) },
              hint: S('打开后，私聊时她会尽量把话挂到具体一句上：你刚说的那句、她以前说过的、她看过的视频标题。挂不上就直说「这个我接不上」，不用「确实」「有道理」这类放哪都成立的话收尾。\n这是强行约束她的说话方式，和本插件「不硬性规定她怎么说」的规矩相冲突，所以默认关闭。\n没有合适素材的时候，她可能还是会说空话——这个开关只能逼她找细节，变不出细节。') })),
          // 只读旁路（2026-11-13，用户 m04163）：把这一轮她读到的身份文档写成一份文件。
          // 放在这里是因为它回答的正是「她刚才那句话怎么来的」——和说话直接相关。
          h('div', { className: 'row', style: { marginTop: '10px', alignItems: 'center' } },
            h('button', { onClick: runTurnExport, disabled: exportBusy },
              exportBusy ? '导出中…' : S('导出此刻她读到的')),
            h('span', { className: 'dim', style: { marginLeft: '10px', fontSize: '12px' } },
              exportNote || S('写一份文件到数据目录的 out/ 下：她的身份文档原文、每段占多少字、哪几段被裁掉了。只读，不改任何东西。')))),
        // 主动说话（0.8.1 本机实验）：只有 .dev 下才出现。频率是上限，不是任务——
        // 开关开着也不代表她每天都会说，说不说由她自己判断（见 lib/proactive.js）。
        // 主动搭话（0.8.1 起，0.9.0 公开）：只留跟「开口」直接有关的事。
        // 劲儿与兴趣是另一套东西，各自一张卡——混在一张卡里，用户分不清哪一项在管什么。
        group('主动搭话',
          S('她可以自己找你说话，不用你先开口。这里调的是上限：开着也可能好几天不说，不是坏了。只在她醒着的时间段里试；开不开一轮看下一张卡的劲儿和桌上有没有东西；开了之后说不说，由她。'),
          h('div', { className: 'grid2' },
            Toggle({ label: S('允许她主动开口'), on: proactiveOn,
              onChange: (v) => { setProactiveOn(v); patchProactive({ enabled: v }) },
              hint: S('还要下一张卡里的「攒劲」也开着，她才会自己开一轮。') }),
            Num({ label: '每天最多搭话', value: proactiveMax,
              // 2026-12-18（审计 3F G24-08）：打字时不逐键发 POST，也不写空串/越界值；
              // 停手 700ms 后按取整值保存，和「安静多久才搭话」的节奏一致。
              onChange: (v) => {
                setProactiveMax(v)
                clearTimeout(uiRuntime.fieldTimers.proactiveMax)
                const raw = String(v ?? '').trim()
                const n = Number(raw)
                if (!raw || !Number.isFinite(n) || n < 0 || n > 12) return
                const maxPerDay = Math.round(n)
                uiRuntime.fieldTimers.proactiveMax = setTimeout(() => {
                  setProactiveMax(maxPerDay)
                  void patchProactive({ maxPerDay })
                }, 700)
              },
              min: 0, max: 12, unit: '次',
              hint: S('上限不是任务，只数她真开口的几次；0 为不主动。范围 0–12：每次开口都是一次模型调用，而且「安静多久才搭话」还卡着间隔，调太高也不会真的说到。') }),
            Num({ label: '安静多久才搭话', value: proactiveIdle,
              onChange: pickProactiveIdle,
              min: QUIET_MINUTES[0], max: QUIET_MINUTES[1], unit: '分钟',
              hint: S('离上一句话（你的或她的）不到这么多分钟，她不会开口。10 分钟–24 小时；她真的开了口之后重新计时。空醒隔 30 分钟，醒了只做了件事、没跟你说话隔 60 分钟。') })),
          adv('高级',
            Text({ label: '发话工具', value: proactiveTools, wide: true,
              placeholder: '工具名，逗号分隔；不填就只认正文',
              // 打字时不逐键保存：停手 700ms 再存，和这一页别的自动保存一样
              onChange: (v) => {
                setProactiveTools(v)
                clearTimeout(proactiveToolsTimer.current)
                proactiveToolsTimer.current = setTimeout(() => patchProactive({ sendTools: v.split(/[,，\s]+/).filter(Boolean) }), 700)
              },
              hint: S('她的正文到不了你那边、要靠工具发时才填；还要在「插件」页放行。') }),
            Toggle({ label: '折叠没开口的轮', on: proactiveCompact,
              onChange: (v) => { setProactiveCompact(v); patchProactive({ foldSilent: v }) },
              hint: S('没开口的那轮在她的历史里折成一行；会让缓存失效。') }),
            Toggle({ label: '你来过也算打破安静', on: proactiveSeen,
              onChange: (v) => { setProactiveSeen(v); patchProactive({ idleCountsSeen: v }) },
              hint: S('默认开：你发一个「嗯」也会重新计时；关掉只认她真听见的话。') }))),
        // 主观能动性（2026-11-08，用户 m00460 追问后拆回独立一张卡）：
        // 它和「主动搭话」不是一件事——搭话管「能不能开口、一天几次」，这一项管「什么时候自己开一轮」。
        // 代码里 drive 只在 maybeProactive 一处被判：先过 proactive 的闸门，再看劲攒够没有。
        group('主观能动性',
          S('她心里会慢慢攒一股想动的劲：离上次自己开一轮越久攒得越多，阶段越往后攒得越快，上次开口没人接时慢一些；桌上有可说的东西会再添一点。只在「她醒着的时间段」里、最多半小时看一次：攒够了、桌上也有东西，才自己开一轮。那一轮她也可能什么都不说，也可以自己动手做一件事——做不做、做什么由她，不用你派。'),
          h('div', { className: 'grid2' },
            Toggle({ label: S('让她自己攒这股劲'), on: driveOn,
              onChange: (v) => { setDriveOn(v); patchGroup('drive', { enabled: v }) },
              hint: S('关掉：她不会自己开一轮，只在你叫她、或者日程到点时才醒。要「允许她主动开口」也开着才起作用。') }),
            Toggle({ label: S('允许她自己动手做一件事'), on: doingOn,
              onChange: (v) => { setDoingOn(v); patchProactive({ allowDoing: v }) },
              hint: '要和上面两项一起开着才会起一轮；不新增定时器，也不占搭话额度。默认关。' })),
          h('div', { className: 'grid2' },
            Sel({ label: '消耗类一天最多', value: doingPerDay,
              onChange: (v) => { setDoingPerDay(Number(v)); patchProactive({ consumePerDay: Number(v) }) },
              // 2026-11-23（用户 m05101）：选项放到 20；当前值不在表里时动态补进去，免得选中项错位。
              options: [...new Set([0, 1, 2, 3, 5, 10, 20, Number(doingPerDay)])].sort((a, b) => a - b),
              fmt: (v) => (Number(v) === 0 ? '0 次 · 不做' : `${v} 次`),
              hint: '看视频、看小说、玩游戏这类算消耗；同一件还要隔三天。写日记、留东西这类创作不占这个额度。' }),
            Sel({ label: '消耗类一周最多', value: doingPerWeek,
              onChange: (v) => { setDoingPerWeek(Number(v)); patchProactive({ consumePerWeek: Number(v) }) },
              options: [...new Set([0, 3, 7, 14, 30, 60, 100, Number(doingPerWeek)])].sort((a, b) => a - b),
              fmt: (v) => (Number(v) === 0 ? '不限' : `${v} 次`),
              hint: '按滚动七天算；0 = 不限。日限和周限哪个先到就按哪个。' })),
          Toggle({ label: '让兴趣也能起一轮', on: interestGateOn,
            onChange: (v) => { setInterestGateOn(v); patchProactive({ interestGate: v }) },
            hint: '同一件事三天里反复出现、七天没因它起过、劲儿到 0.9 才起；一天最多一次。默认关。' }),
          adv('高级',
            Text({ label: '外部工具算哪类', value: doingClasses, wide: true,
              placeholder: '每行一个：工具名=consume（也可以是 produce/effect/self）；留空 = 不限额',
              onChange: (v) => {
                setDoingClasses(v)
                clearTimeout(doingClassesTimer.current)
                doingClassesTimer.current = setTimeout(() => patchProactive({ toolClasses: parseToolClasses(v) }), 700)
              },
              hint: '留空 = 所有工具都不限额：外部工具一律按 effect，不拦、也不当消耗。只影响主动回合的限流；consume 才算消耗。' }))),
        // 她留下的东西（2026-11-23，用户 m01320 / m01616）：原来「一天两版」写死在 works.js，
        // 有的用户想让她一天多改几版，她自己也会因为改不动停在第二版。
        // 旧版留不留也在这里：这个开关说的是「只留最后一版」，开＝只留最后一版；默认关着＝每一版都留着。
        group(S('她做的东西'),
          '这里调「一天最多几版」和旧版要不要留着。作品本身在「现在」页看，改版也从那里翻。',
          h('div', { className: 'grid2' },
            Num({ label: '一天最多几版', value: worksVersionsPerDay,
              // 2026-12-18（审计 3F G24-08）：同样防抖；顺手补上界校验，别把 25 立即写盘等服务器 clamp。
              onChange: (v) => {
                setWorksVersionsPerDay(v)
                clearTimeout(uiRuntime.fieldTimers.worksVersionsPerDay)
                const raw = String(v ?? '').trim()
                const n = Math.round(Number(v))
                if (!raw || !Number.isFinite(n) || n < 1 || n > 20) return
                uiRuntime.fieldTimers.worksVersionsPerDay = setTimeout(() => {
                  setWorksVersionsPerDay(n)
                  void patchGroup('works', { versionsPerDay: n })
                }, 700)
              },
              min: 1, max: 20, unit: '版',
              hint: '含当天留的第一版：2 = 留一件、再改一版。调大之后同一天就能多改几版；按本地日期算、跨天重置。范围 1–20。' }),
            Toggle({ label: '只留最后一版', on: !worksKeepVersions,
              onChange: (v) => {
                const keep = !v
                setWorksKeepVersions(keep)
                patchGroup('works', { keepVersions: keep })
              },
              hint: '开着：改版换掉上一版、旧文件删掉，家里只留现在这一版；翻旧版号会照实说旧版不在了。关掉：每一版都留着，改版不覆盖上一版。' }))),
        // 桌面提醒（issue #69）：开关与接口早已有，界面上一直没有入口，
        // config.notify.enabled 就永远是 false——页面上那圈轮询等于白跑。
        // 判据是 notify.js 的 lastUtteranceToday：当天她说过的任何一句都算，
        // 定时醒来、你叫醒她、聊天里留下的话都会弹，不只是主动搭话（issue #69）。
        group('桌面提醒',
          S('页面开着的时候，她当天说过话就会弹一条系统通知：定时醒来、你叫醒她、她自己找你，都算。一天最多一次；页面关着就不提醒——第二天打开观测台，她说过的话都还在。'),
          h('div', { className: 'grid2' },
            Toggle({ label: S('她说话时在系统里提醒我'), on: notifyOn,
              onChange: async (v) => {
                setNotifyOn(v)
                try {
                  const r = await jpost('/notify', { enabled: v })
                  setNotifyOn(Boolean(r?.enabled))
                  setNote(r?.enabled
                    ? S('提醒开着：她说话时会弹系统通知（一天最多一次）。')
                    // 关着时服务端一律回 due:false，页面顶上的气泡也跟着不出了（issue #69）
                    : S('提醒关掉了：系统通知和页面顶上的气泡都不会再出。她说过的话照样在观测台里。'))
                } catch (e) {
                  setNotifyOn(!v)
                  setErr(e.message)
                }
              },
              hint: '默认关。开着也要浏览器先给通知权限，没有权限时退成页面顶上的气泡。' }),
            (notifyPerm === 'granted'
              ? h('p', { className: 'hint' }, '浏览器通知权限已经有了。')
              : h('button', { className: 'btn', onClick: allowNotify }, '允许浏览器通知')))),
        // 兴趣与惦记：她醒来时桌上摆的那几样东西。
        group('兴趣',
    S('她醒来的时候，桌上会摆几样她自己的东西：她反复问起过的事、翻到过的旧句子、她提过想要或试过才发现手上没有的东西、最近总回到的那件事，还有她留的那句话之后你来没来过。这些只给她看，不会变成待办。关掉之后这些连同旧句子都不摆；主动搭话开不开一轮不看这个开关。'),
          h('div', { className: 'grid2' },
            Toggle({ label: '醒来时把这些摆出来', on: interestOn,
              onChange: (v) => { setInterestOn(v); patchGroup('interest', { enabled: v }) },
              hint: '关掉：只叫醒，桌上不放东西。' })),
          h('div', { className: 'grid2' },
            Toggle({ label: '醒着没事时，自己找点事做', on: selfWakeOn,
              onChange: (v) => { setSelfWakeOn(v); patchGroup('memory', { selfWake: v }) },
              hint: S('过去 7 天她一件自己的事都没做时，下一次醒来不派活：她可以翻翻旧句子、写点什么，或者什么都不做。摆旧句子的那种醒来归「兴趣」管，关这里不影响。') }))),
        group('旧话提醒',
          S('只影响聊天和读材料时给她看的提示。关闭总开关会保留下面的选择。'),
          h('div', { className: 'grid2' },
            ...[
              ['enabled', '线索总开关', '关掉后暂停下面三种提示，保留各项选择。'],
              ['judge', '聊天时提示旧话', S('提到相关话题时，给她看一句以前的判断、规矩或立场。')],
              ['flash', '聊天时提示未了事项', S('说到还没办完的事时，提醒她想起相关的便条、约定或问题。')],
              ['material', '读材料时提示未了事项', S('读到相关字幕时，在末尾附上她还记挂的事。')],
              ['withExternalMemory', '接入外部记忆后仍提示旧判断', '默认关闭。需要同时开启「聊天时提示旧话」。暂停日常记忆时不提示旧判断。'],
            ].map(([key, label, hint]) => Toggle({ label, hint, on: cue[key] === true,
              onChange: (v) => {
                setCue(prev => ({ ...prev, [key]: v }))
                patchGroup('cue', { [key]: v })
              } })))),
        // 梦：独立一张卡（用户 m02765 要求从「日记」里拿出来——它跟日记不是一件事）。
        group('做梦',
          null,
          h('div', { className: 'grid2' },
            Toggle({ label: S('允许她记梦'), on: dreamEnabled,
              onChange: (v) => { setDreamEnabled(v); patchGroup('dream', { enabled: v }) },
              hint: `只能用${SELF_SHE}自己说过的话拼，每天最多一条，不算成长。${dreamSwitchNote}` }))),
        group('日记',
          S('写不写由她；内容在「住所」页。'),
          h('div', { className: 'grid2' },
            Toggle({ label: '写日记', on: diaryEnabled,
              onChange: (v) => { setDiaryEnabled(v); patchDiary({ enabled: v }) },
              hint: S('关掉后她写不了新的；已写的不删，关着时你也看不到。') }),
            Toggle({ label: '让我看日记', on: diaryVisible,
              onChange: (v) => { setDiaryVisible(v); patchDiary({ visible: v }) },
              hint: '打开后能翻全部日记，包括以前写的。' }),
            Sel({ label: '日记留多久', value: diaryKeep,
              onChange: (v) => { setDiaryKeep(v); patchDiary({ keepDays: Number(v) }) },
              options: [0, 30, 90, 365, 3650],
              fmt: (v) => (Number(v) === 0 ? '永久保留' : `${v} 天`),
              hint: '写日记时顺手清一遍：超过这个天数的会从 diary/ 里删掉。想看历史就选永久。' }))),
        group('回头想',
          // 2026-11-12 用户 m01531 / m01650：说明下面直接列她现在**真会看到**的问法。
          // 问哪一句看她这段时间身上发生过什么，一次只问一句；没有可问的就跳过这次。
          h('span', null,
            S('隔几天提醒她停下来想一想。问哪一句看她这段时间身上发生过什么，一次只问一句：'),
            h('span', { style: { display: 'block', marginTop: '6px', paddingLeft: '2px' } },
              S('· 她改过口：「你上一句说「A」，这一次说「B」。上一句当时在哪样的情况下是对的？」')),
            h('span', { style: { display: 'block', paddingLeft: '2px' } },
              '· 两句反着：「A」，你也说过「B」。你现在更站哪一句，为什么？'),
            h('span', { style: { display: 'block', paddingLeft: '2px' } },
              '· 两句像：「A」和「B」都是你说的。它们是不是一件事的两个情况？取决于什么？'),
            h('span', { style: { display: 'block', paddingLeft: '2px' } },
              '· 只有经历：这阵子，哪件事你到现在还会想一下？它让你更确定了什么，或者推翻了什么？'),
            h('span', { style: { display: 'block', paddingLeft: '2px' } },
              '· 这个月已经问过两次以上，末尾再加一句：这个月你变的那一点，写给以后的自己看，你会怎么写？')),
          h('div', { className: 'grid2' },
            Num({ label: '回头想间隔', value: sleepEvery, onChange: setSleepEvery, min: 0, max: 60, unit: '天',
              hint: S('到那天醒来时提醒她。这一天不再判空醒（旧句子那一摊顺延到下一次醒来），所以不会被摆料吃掉。0 为不提醒。') }),
            Num({ label: '总共留几条自述', value: sleepKeep, onChange: setSleepKeep, min: 0, max: 100, unit: '条',
              hint: S('超出后最早的折进「更早以前」，原文还在事件流里、她用 her_recall 翻得到。0 = 不限制（都留着）。') }))),
        groupFull('四个阶段与三道瓶颈',
          '阶段按天数推进；瓶颈没过就停在原阶段，成长期满后放行。',
          h('div', { style: { fontSize: '13px', lineHeight: '1.9', opacity: 0.85 } },
            ...STAGE_LINES.map((line, i) => h('div', { key: 'sh' + i, style: { marginTop: i ? '4px' : '0' } }, line)))),
        )

      // 她写的小纸条（2026-10-29 用户 m02105：原记忆页的「信箱」卡改名字、改描述，
      // 并搬到住所页——放在日记下面、插件自检上面）。内容只放 `letter=true` 的行：
      // 她在对话框里说的话本来就在对话里，值得单列出来看的只有「特意留的那几句」。
      const inboxCard = groupFull(S('她写的小纸条'),
        S('特意留给你的话。某种意义上代表她当前的状态，可能含有关键信息。'),
        h('div', { className: 'row', style: { marginBottom: '8px' } },
          inbox && inbox.unread ? h('span', { className: 'badge', title: '有话留给你' }, `未读 ${inbox.unread}`) : null),
        !inbox ? h('p', { className: 'empty' }, '读取中…')
          : !inbox.rows.length ? h('p', { className: 'empty' }, S('还没有留话。她想起你的时候会留一句。'))
          : h('div', null,
              h('div', { className: 'row', style: { marginBottom: '8px' } },
                h('button', { onClick: markInbox, disabled: busy === 'inbox' || !inbox.unread },
                  inbox.unread ? '都看过了' : '已全部看过'),
                h('span', { className: 'dim' }, `共 ${inbox.total} 张 · 未读 ${inbox.unread} 张 · 数据文件夹里也存了一份 inbox.md`)),
              inbox.rows.slice(0, 20).map((r) => h('div', { key: r.id, style: { marginTop: '10px' } },
                h('p', { className: 'dim' },
                  `${localStamp(r.ts)}${r.unread ? ' · 未读' : ''}`),
                h('div', { className: 'said' }, esc(r.text))))),
      )

      // ---------------------------- 住所 ----------------------------
      // 这一页回答的是「东西都在哪」，不是「怎么调她」。
      // 请求事件：在住所页补答（弹卡超时之后仍能答；答过的不再改）。
      // 2026-11-21（用户 m03230）：以前只按位置传 verdict，第三个选项（「我来改」这种）
      // 一律落成 later，原文又不传，账上就只剩一句「以后再说」，事后没法查。
      // 现在把点中的那句原文一起当 reason 传上去；「以后再说」那颗仍然只有 later、不带 reason。
      async function answerAsk(id, verdict, reason = '') {
        if (askBusy) return
        setAskBusy(id)
        try {
          // 2026-12-18（审计 3F G24-09）：先等作答请求回来再刷新列表；提交失败就是没答上，
          // 不能把「刷新列表失败」误报成「没答上」。两段各自 try：提交成功、刷新失败时提示刷新失败。
          let r
          try {
            r = await jpost('/ask', { action: 'answer', askId: id, verdict, reason: String(reason || '') })
          } catch (e) {
            setAskMsg(`没答上：${e.message}`)
            // 多半是别的地方先答了：把列表刷新一下，别还留着这张卡
            jget('/ask').then(setAsks).catch(() => {})
            return
          }
          if (r?.ok) {
            setAskMsg('答好了。')
            try { setAsks(await jget('/ask')) } catch { setAskMsg('答好了，但列表刷新失败；重新打开这一页可以看最新状态。') }
          } else {
            setAskMsg(String(r?.why || '没答上。'))
            jget('/ask').then(setAsks).catch(() => {})
          }
        } catch (e) {
          setAskMsg(`没答上：${e.message}`)
        } finally { setAskBusy('') }
      }

      // 「这事已经过去了」（2026-11-20）：只加一条 ask-done 记账，不改当时的答复。
      // 那张卡问的东西后来自己到手了、或者已经不需要了，用这一颗给它一个后来的结局。
      // 用户 m00849 定的：先摆一个确认框说清这一笔记什么、记完之后她会怎样，点确定才写。
      async function doneAsk(id) {
        if (askBusy) return
        setAskBusy(id)
        try {
          let r
          try {
            r = await jpost('/ask', { action: 'done', askId: id })
          } catch (e) {
            setAskMsg(`没记上：${e.message}`)
            jget('/ask').then(setAsks).catch(() => {})
            return
          }
          if (r?.ok) {
            setAskMsg('记成过去了。这张卡不会再挂着。')
            try { setAsks(await jget('/ask')) } catch { setAskMsg('记成过去了，但列表刷新失败；重新打开这一页可以看最新状态。') }
          } else {
            setAskMsg(String(r?.why || '没记上。'))
            jget('/ask').then(setAsks).catch(() => {})
          }
        } catch (e) {
          setAskMsg(`没记上：${e.message}`)
        } finally { setAskBusy('') }
      }

      const homePage = h('div', { className: 'page' },
        group('XM 住在哪',
          S('她在侧栏里的工作区和会话。'),
          !home ? h('p', { className: 'empty' }, '读取中…')
            : h('div', null,
                rowTip('工作区', home.workspace?.ok ? '已建好' : '没建起来',
                  '插件建的那个工作区，默认叫「大肥鱼的家」。'),
                rowTip('会话', home.session?.ok ? '「跟大肥鱼说话」那条' : '没建起来，下面有备用框',
                  S('你和她说话的那条；聊满轮数自动换新，旧的留档。')),
                rowTip('身份文件', home.selfDoc?.exists ? `${home.selfDoc.bytes} 字节` : '还没有',
                  S('她每轮读的身份文本在磁盘上的副本，不进对话记录。')),
                home.session?.ok ? null : group('备用说话入口',
                  S('她的会话还没建起来时，用这里跟她说话。'),
                  h('div', { className: 'form' },
                    h('textarea', {
                      value: sayText,
                      placeholder: '说点什么。大肥鱼会按自己的方式回——也可能不回。',
                      onChange: (e) => setSayText(e.target.value),
                      onKeyDown: (e) => {
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send() }
                      },
                    }),
                    h('div', { className: 'row' },
                      h('button', { onClick: send, disabled: busy === 'say' || !sayText.trim() },
                        busy === 'say' ? '等大肥鱼想…' : '说给大肥鱼'),
                      h('span', { className: 'dim' }, 'Ctrl+Enter 发送。'))),
                  said.length
                    ? h('div', { style: { marginTop: '10px' } },
                        h('p', { className: 'dim' }, '大肥鱼刚刚说的'),
                        ...said.map((x) => h('div', { className: 'said', key: x.id }, esc(x.text))))
                    : null))),

        group(S('她的请求'),
          S('她有事想征求你同意的时候，会弹一张卡。这里能看到问过什么、你怎么答的；没答的可以在这里补答；放了 24 小时没人答的会自动记成「以后再说」，那条之后还能再答一次；已经答过「可以」或「这次不行」的就不能改了；点过「这事已经过去了」的卡也不再收答复。一天最多一次，一周最多三次。'),
          !asks ? h('p', { className: 'empty' }, '读取中…')
            : (() => {
                const pend = Array.isArray(asks.pending) ? asks.pending : []
                const items = (Array.isArray(asks.items) ? asks.items : []).slice().reverse()
                const wordOf = (a) => {
                  if (a.done) return '已经过去'
                  if (a.pending) return '还没答'
                  if (a.verdict === 'approve') return '可以'
                  if (a.verdict === 'reject') return '这次不行'
                  if (a.verdict === 'later') return a.reason ? String(a.reason) : '以后再说'
                  return ''
                }
                return h('div', null,
                  askMsg ? h('p', { className: 'hint' }, askMsg) : null,
                  pend.length
                    ? h('div', null,
                        h('p', { className: 'dim' }, '还没答的'),
                        ...pend.map((a) => h('div', { className: 'said', key: a.id },
                          esc(a.question),
                          h('div', { className: 'row', style: { marginTop: '6px' } },
                            ...(a.options?.length ? a.options : ['可以', '这次不行']).map((label, i) =>
                              h('button', {
                                key: `${a.id}-${i}`,
                                disabled: askBusy === a.id,
                                onClick: () => answerAsk(
                                  a.id,
                                  i === 0 ? 'approve' : i === 1 ? 'reject' : 'later',
                                  i >= 2 ? String(label) : '',
                                ),
                              }, label)),
                            h('button', { className: 'ghost', disabled: askBusy === a.id, onClick: () => answerAsk(a.id, 'later') }, '以后再说')))))
                    : h('p', { className: 'empty' }, '现在没有等你答的。'),
                  items.length
                    ? h('div', { style: { marginTop: '12px' } },
                        h('p', { className: 'dim' }, '最近的'),
                        ...items.slice(0, 8).map((a) => h('div', { className: 'said', key: a.id },
                          esc(a.question),
                          '　',
                          h('span', { className: 'tag' }, wordOf(a)),
                          // 补答（2026-12-06，用户 m01762）：超时 /「以后再说」结的案没有副作用，
                          // 后来真答了就以新的一条为准；已经答过「可以/这次不行」的不翻案。
                          !a.done && a.verdict === 'later'
                            ? h('div', { className: 'row', style: { marginTop: '6px' } },
                                h('span', { className: 'dim' }, '改一下：'),
                                ...(a.options?.length ? a.options : ['可以', '这次不行']).map((label, i) =>
                                  h('button', {
                                    key: `${a.id}-again-${i}`,
                                    disabled: askBusy === a.id,
                                    onClick: () => answerAsk(
                                      a.id,
                                      i === 0 ? 'approve' : i === 1 ? 'reject' : 'later',
                                      i >= 2 ? String(label) : '',
                                    ),
                                  }, label)),
                                h('button', { className: 'ghost', disabled: askBusy === a.id, onClick: () => answerAsk(a.id, 'later') }, '以后再说'))
                            : null,
                          a.done ? null : (askDoneAsk === a.id
                            // 二次确认（2026-11-20 用户 m00849）。这一笔写了撤不回来，
                            // 所以先把「它记的是什么」和「记下去之后她会怎样」念一遍，再让人按确定。
                            ? h('div', {
                                style: {
                                  marginTop: '8px', padding: '8px 10px', borderRadius: '6px',
                                  border: '1px solid #d8c9a8', background: 'rgba(0,0,0,0.02)',
                                },
                              },
                                h('div', { className: 'dim' },
                                  S('这一笔记的是「后来的结局」：她当时问的那件事，你这边已经真的替她办好了，或者已经不需要了。')),
                                h('div', { className: 'dim', style: { marginTop: '4px' } },
                                  S('记下去以后，她那边不再挂着这张卡，也不会再念「你问过…（以后再说）」；'
                                    + '当时那天的答复不改，这一笔也撤不回来。')),
                                h('div', { className: 'dim', style: { marginTop: '4px' } },
                                  S('确定这件事已经为她解决了吗？')),
                                h('div', { className: 'row', style: { marginTop: '6px' } },
                                  h('button', {
                                    disabled: askBusy === a.id,
                                    onClick: () => { setAskDoneAsk(''); doneAsk(a.id) },
                                  }, '确定，这事已经过去了'),
                                  h('button', {
                                    className: 'ghost',
                                    onClick: () => setAskDoneAsk(''),
                                  }, '算了')))
                            : h('button', {
                                className: 'ghost',
                                style: { marginLeft: '8px' },
                                onClick: () => { setAskDoneAsk(a.id); setAskMsg('') },
                              }, '这事已经过去了')))))
                    : null)
              })()),

        group('日记',
          '在「成长」页打开「让我看日记」后显示，一天一页。',
          !diary ? h('p', { className: 'empty' }, '读取中…')
            : !diary.enabled ? h('p', { className: 'empty' }, '没在写日记。')
            : !diary.visible ? h('p', { className: 'empty' },
                `已写 ${(diary.lockedDates || []).length} 天，但设置里是不给你看。`)
            : !diaryDates.length ? h('p', { className: 'empty' }, '还没写')
            : h('div', null,
                diaryDates.length > 1
                  ? h('div', { className: 'row pager' },
                      h('button', {
                        className: 'ghost',
                        disabled: diaryIdx >= diaryDates.length - 1,
                        onClick: () => setDiaryDay(diaryIdx + 1),
                      }, '← 更早'),
                      h('span', { className: 'dim' }, `${diaryCur}　${diaryIdx + 1} / ${diaryDates.length}`),
                      h('button', {
                        className: 'ghost',
                        disabled: diaryIdx <= 0,
                        onClick: () => setDiaryDay(diaryIdx - 1),
                      }, '更晚 →'))
                  : h('p', { className: 'dim' }, diaryCur),
                diaryCache.current[diaryCur] === undefined
                  ? h('p', { className: 'empty' }, '读取中…')
                  : diaryCache.current[diaryCur] && typeof diaryCache.current[diaryCur] === 'object'
                    // 2026-12-18（审计 3F G23-05）：读失败留下错误和一个重试按钮，不能让页面一直「读取中…」。
                    ? h('div', null,
                        h('p', { className: 'warn' }, `日记没读出来：${diaryCache.current[diaryCur].error || '读取失败'}`),
                        h('button', {
                          onClick: () => {
                            delete diaryCache.current[diaryCur]
                            setDiaryTick((n) => n + 1)
                          },
                        }, '重试'))
                    : h('pre', null, esc(diaryCache.current[diaryCur])))),

        // ---- 她的东西（1.0.4，2026-11-16；2026-11-16 用户要求从状态页搬到住所页，放在日记下面）----
        // 和日记、梦、小纸条归在一起：都是「她在家里留下的、可以翻看的东西」，
        // 不是设置项，也不是可以裁决的规则。只读——没有新建、没有删除。
        worksCard,
        workView,

        // ---- 梦（2026-10-30 m02837；0.9.0 起对所有人显示；2026-11-05 用户 m03247 搬到住所页，和日记、小纸条放一起）----
        // 0.9.0 拆了 .dev 门：her_dream 对所有人注册，`/dream` 也不再 404，所以这张卡不再按 dev 藏。
        // 2026-11-05：改成「昨夜」一张卡——梦不是她的成长数据，是一句给她自己和给你看的话。
        // 卡片右下角把她引用的那几行原文摆出来，让你一眼看见这句梦是从哪儿长出来的。
        group(S('她做过的梦'),
          S('她用自己说过的话拼成的梦；不算成长，不进她的判断。'),
          !dreams ? h('p', { className: 'dim' }, '还没读到。')
            : !(dreams.items ?? []).length ? h('p', { className: 'dim' }, S('她还没记过梦。'))
            : (() => {
                const list = dreams.items ?? []
                const latest = list[list.length - 1]
                const older = list.slice(0, -1).reverse().slice(0, 5)
                const when = (ts) => {
                  const d = new Date(ts)
                  if (!Number.isFinite(d.getTime())) return ''
                  const hours = (Date.now() - d.getTime()) / 3_600_000
                  return hours >= 0 && hours <= 30 ? '昨夜' : `${d.getMonth() + 1} 月 ${d.getDate()} 日`
                }
                return h('div', null,
                  h('div', { className: 'hint', style: { margin: '0 0 4px' } }, when(latest.ts)),
                  h('div', { style: { fontSize: '15px', lineHeight: 1.8 } }, latest.text),
                  (latest.sources ?? []).length
                    ? h('div', { style: { marginTop: '10px' } },
                        h('div', { className: 'dim', style: { margin: '0 0 3px' } }, '这句话是从这几行长出来的'),
                        ...latest.sources.map((s) => h('div', { className: 'dim', key: s.id },
                          s.text ? `「${s.text}」` : `（这条已经翻不到了：${s.id}）`)))
                    : null,
                  older.length
                    ? h('div', { style: { marginTop: '12px' } },
                        h('div', { className: 'dim' }, `更早的 ${list.length - 1} 条`),
                        ...older.map((d) => h('div', { key: d.id, style: { marginTop: '6px' } },
                          h('div', { className: 'hint', style: { margin: '0 0 2px' } }, `${d.day} · 引用了 ${(d.refs ?? []).length} 件`),
                          h('div', null, d.text))))
                    : null)
        })),

        inboxCard,

        group('本插件工作自检',
          '查状态库、登录、宿主接口、工具，以及 B 站连不连得上。',
          risk && risk.cooling
            ? h('p', { className: 'warn' },
                `B 站那边正在冷却，还有约 ${risk.remainMin} 分钟。冷却期${SELF_SHE}不刷站，但照常醒来说话。`)
            : risk?.memory?.readMs > 0
              ? h('p', { className: 'dim' },
                  `刚才被 B 站拦过一次，${SELF_SHE}自己歇一会儿（还有约 ${Math.ceil(risk.memory.readMs / 1000)} 秒）。这层只是进程内的，重启就清空。`)
              : null,
          h('div', { className: 'row' },
            h('button', {
              disabled: checking,
              onClick: () => {
                setChecking(true)
                setCheckErr('')
                jget('/selfcheck?net=1').then((v) => { setChecks(v) })
                  // 2026-12-18（审计 3F G24-10）：以前失败被吞掉，界面毫无反应；现在把原因说出来。
                  .catch((e) => setCheckErr(String(e?.message || e || '未知错误')))
                  .finally(() => setChecking(false))
              },
            }, checking ? '正在查…' : '检查一下')),
          checkErr ? h('p', { className: 'warn' }, `自检没查成：${checkErr}`) : null,
          checks
            ? h('div', { style: { marginTop: '10px' } },
                h('p', { className: 'hint' }, `${checks.summary || ''}（${localStamp(checks.checkedAt)}）`),
                h('ul', null, (checks.items || []).map((c) => h('li', { key: c.id },
                  `${c.ok ? '✓' : '✗'} ${c.label}${c.detail ? ` — ${c.detail}` : ''}`,
                  // 修法单独占一行：以前塞在 .tag 胶囊里，一句话还行；
                  // 2026-10-28 加的「看画面」修法有三步，胶囊会被撑成挤在一起的长条。
                  !c.ok && c.fix
                    ? h('div', { className: 'hint', style: { marginTop: '3px' } }, c.fix)
                    : null))))
            : null),
        )

      // ---------------------------- 上网 ----------------------------
      // 视频观看历史分页（2026-10-28 用户 m00416；当晚按用户反馈改成「随量自适应」；
      // 2026-12-01 改成两列大图卡片之后重排档位）：
      // 0.6.6 之前是「按天分组、每页三天」——一天刷 10 条、查 3 天就是 30 条挤在一屏。
      // 现在**按条翻页**，并且每页条数不是一个死数字，而是按「一天实际刷几条」分档：
      //   一共 ≤ 8 条 → 一页全放下，连翻页条都不出（别让人看到「第 1 / 1 页」这种噪音）；
      //   日均 > 20 条 → 6 条/页（3 行）；> 10 → 8 条/页（4 行）；其余 8 条。
      // 两列之后一页要凑成偶数，否则最后一行只挂一张、看着像缺了东西。
      // 也就是刷得越密、每页越短：重度用户一屏不会顶到十几张封面，轻度用户又不用为翻页而翻页。
      const HIST_PAGE_MAX = 8
      const histFlat = (hist?.groups || []).flatMap((g) =>
        (g.items || []).map((it) => ({ ...it, date: g.date })))
      const histDayCount = (hist?.groups || []).length
      // 搜索 + 挑一天（2026-11-24，用户 m01923；当晚按 m02329 收到服务端）：
      // 记录攒到几百条之后，只有「查多久」一颗不够用——想找「那个讲 XX 的视频」、想找「上周三看的」
      // 都得自己一页页翻。词交回服务端筛（/history?q=，见 lib/history.js），这样 365 天全量也不用
      // 先把七万条发到浏览器再丢掉；日子仍然在客户端挑，它只是「列表里有的那几天」。
      const histDates = (hist?.groups || []).map((g) => g.date)
      const histFound = histPick ? histFlat.filter((it) => it.date === histPick) : histFlat
      const histFiltered = Boolean(histPick) || Boolean(String(histQ || '').trim())
      // 「这段一共几条」用服务端报的 total（它数的是真账本，筛完之后也是它数）；
      // 手上这份是逐条摊平的，没筛时两者应当一致，不一致就取大的那个，别少报。
      const histAll = histErr ? 0 : Math.max(histFlat.length, Number(hist?.total) || 0)
      // 当前选的天数没读到（histErr）：手上那份不是这个天数的，翻页条也不出（列表本身见下面的 histErr）
      const histTotal = histErr ? 0 : histFound.length
      const histPerDay = histDayCount ? histFlat.length / histDayCount : 0
      const histPageSize = histTotal === 0 ? HIST_PAGE_MAX
        : histTotal <= 8 ? histTotal + (histTotal % 2)
          : histPerDay > 20 ? 6
            : HIST_PAGE_MAX
      const histPages = Math.max(1, Math.ceil(histTotal / histPageSize))
      const histAt = Math.min(histPage, histPages - 1)
      const histSlice = histFound.slice(histAt * histPageSize, histAt * histPageSize + histPageSize)
      // 大图卡片一页就能顶出屏幕，翻完页得把列表顶端带回视野，否则看到的还是页面底部，
      // 会以为没翻过去。只在点翻页时滚，敲搜索词时不动（否则每按一个字页面就往下跳）。
      const histListRef = useRef(null)
      const histGo = (p) => {
        setHistPage(p)
        const node = histListRef.current
        if (node && typeof node.scrollIntoView === 'function') {
          setTimeout(() => node.scrollIntoView({ block: 'start', behavior: 'smooth' }), 0)
        }
      }
      const histPager = histPages > 1
        ? h('div', { className: 'row' },
          h('button', { disabled: histAt <= 0, onClick: () => histGo(histAt - 1) }, '较新'),
          h('span', { className: 'dim' }, `第 ${histAt + 1} / ${histPages} 页 · 一页 ${histPageSize} 条`),
          h('button', { disabled: histAt >= histPages - 1, onClick: () => histGo(histAt + 1) }, '更早'))
        : null
      const histHow = (how) => (how === 'watch' ? '看过画面' : how === 'look' ? '点开读过' : '只是翻到过')
      // 一天有几十条时，一页装不下：按日期把这一页重新切成几块，每块自己带日期头。
      // 头里报「本页 n / 共 N 条」，这样翻到第二页也知道后面还有这一天。
      const histDayTotal = new Map()
      for (const it of histFound) histDayTotal.set(it.date, (histDayTotal.get(it.date) || 0) + 1)
      const histPageGroups = []
      for (const it of histSlice) {
        const g = histPageGroups[histPageGroups.length - 1]
        if (g && g.date === it.date) g.items.push(it)
        else histPageGroups.push({ date: it.date, items: [it] })
      }

      const biliPage = h('div', { className: 'page' },
        // 第二个参数是这一组的说明（note），控件从第三个起。0.9.5 把装控件的 grid2 填进了 note 位，
        // 两个控件被包进了 <p class="hint">。
        group('上网', null,
          h('div', { className: 'grid2' },
            Toggle({ label: S('允许她上网（B 站）'), on: biliOn, onChange: setBiliOn,
              hint: S('关掉后她自己翻视频、看画面、发评论都用不了。') }),
            TimeRange({ label: '上网时间段（未成年人模式）', from: browseFrom, to: browseTo, onFrom: setBrowseFrom, onTo: setBrowseTo,
              hint: S('默认跟着「几点醒」走。她睡着的时候不会出门翻视频，醒来那一刻才现去翻（她自己临时去看不受这条限制）。') })),
          Toggle({ label: S('按时间自动替她逛一圈'), on: browseOn, onChange: setBrowseOn,
            hint: S('到点自己出去走一趟：只看、只记，不叫醒她，也不会把视频标题塞进每一轮。她下次醒来只会看到一行「今天又翻到了哪几条」。') }),
          h('div', { className: 'row', style: { marginTop: '8px' } },
            h('button', {
              className: 'ghost',
              onClick: browseNow,
              disabled: busy === 'browse-now' || !biliOn,
              title: S('整理已经刷到、还没给她看的视频；没有积压时只提示，不会叫醒她。'),
            }, busy === 'browse-now' ? '正在翻…' : '现在去看积压的视频')),
          h('p', { className: 'hint', style: { marginTop: '6px' } },
            S('有积压时会在她那边开一轮，让她自己挑；没有积压时只提示，不会叫醒她。'))),
        group('翻视频',
          // 「每天最多刷几次」只有自动逛读；她自己翻（bili_look）不受它限制，其余几项两边都用。
          S('她翻首页、搜索、相关推荐或点开一条时用这几项；「每天最多刷几次」除外，它只管自动逛。'),
          h('div', { className: 'grid2' },
            Num({ label: '每天最多刷几次', value: browsePerDay, onChange: setBrowsePerDay, min: 0, max: 10, unit: '次',
              hint: S('自动逛一天最多走几趟；一趟 = 逛一圈首页/排行，挑几条看。她自己去翻不算在里面；0 为不自动逛。范围 0–10：每趟都是一串 B 站接口请求，调太高容易被风控。') }),
            Num({ label: '整理只看最近几天', value: browsePendingDays, onChange: setBrowsePendingDays, min: 1, max: 60, unit: '天',
              hint: S('自动整理只翻这段时间里刷到、还没给她看的；一个月前那些翻到过又没判过的旧视频，不会再被重新摆出来。范围 1–60。\n手动按「现在去看积压的视频」不受它限制——那次就是要清干净，摆完的会记一笔「清掉了」，以后都不再提。') }),
            Num({ label: '每次翻几条', value: browseTopN, onChange: setBrowseTopN, min: 1, max: 20, unit: '条',
              hint: S('一次最多挑几条给她；挑中的每条都整条取来，简介、标签和热评一起给她。') }),
            Num({ label: '每条读几条热评', value: browseDeepRead, onChange: setBrowseDeepRead, min: 0, max: 20, unit: '条',
              hint: '超过 20 按 20 算；0 为不读热评。' }),
            Num({ label: '每条读几条弹幕', value: browseDanmaku, onChange: setBrowseDanmaku, min: 0, max: 30, unit: '条',
              hint: S('按时间均匀抽，最多给她看 8 条（从头到尾等距挑）；0 为不抽。') })),
          // 评论区里别人的话（2026-10-24，用户 m02454）：改的不是刷几次，而是她的认知来源里要不要算上陌生人。
          // 2026-11-08（用户 m00460）：并入「翻视频」一张卡，文案不动。
          // #59 后续：开关只管记不记那一句（voices.js 的 recordVoice），热评照样拼进她读到的正文（browse.js），
          // 原名「把评论区的话也给她读」让人以为关掉就读不到，所以改名；说明也补上记下的那句会用在哪。
          Toggle({ label: S('允许她读字幕'), on: subOn, onChange: setSubOn,
            hint: S('打开后她能按句查某条视频里说了什么：一次给一页或整篇（见下一项）、带时间点。\n关掉只是这一项用不了，已经查过的记录也不删。') }),
          // 一次读多少（2026-11-21，用户 m01746 / issue #155）：两档，不是人格旋钮——
          // 它决定的是「这台机器一次愿意为她付多少上下文」，和上面那颗开关同级。
          Sel({ label: S('她一次读多少字幕'), value: subRead, onChange: setSubRead,
            options: ['page', 'whole'],
            fmt: (v) => (v === 'whole' ? '一次读完（单条上限 3 万字）' : '一页 2800 字（默认）'),
            hint: S('一页 2800 字：先给这一页，想往后读就把页尾那句的时间填进 from；一小时的视频约 10 页。\n一次读完：整条字幕一次给她，单条上限 3 万字，超过就退回一页页读。\n读得越多，翻页的往返和 B 站请求越少，但整篇会一次占掉几万 token。') }),
          Toggle({ label: '记下评论区的一句话', on: browseVoices, onChange: setBrowseVoices,
            hint: S('每次浏览最多记 1 条：优先跨视频重复出现的那句，其次高赞短句，最后才 25% 随机抽；同一句 30 天内不再记。7 天内记下的、她还没自己说过的最近一句，会摆进她的自我描述，也可能出一张事件卡问她怎么看。\n关掉就不再记新的；已经记下的那句最多再摆 7 天，之后这两样就都没有了。热评照样跟着视频给她读，不想让她读热评，把「每条读几条热评」设成 0。') })),
        group('看视频画面',
          S('她点名一条视频，抽几帧拼成一张图来看。这一组只管视频抽帧，跟她读你发的图片、本机图片没有关系。'),
          h('div', { className: 'grid2' },
            Toggle({ label: '允许看视频画面', on: videoOn, onChange: setVideoOn,
              hint: S('需要本机有 ffmpeg，且「允许她上网」开着。') }),
            Num({ label: '每天看几条视频画面', value: videoPerDay, onChange: setVideoPerDay, min: 0, max: 6, unit: '条',
              hint: S('看成功一条算一条；每条抽几帧拼成一张图。0 为不看。它只管 bili_watch（视频抽帧），不影响她读你发的图或本机图片。') }),
            Num({ label: '每条取几帧', value: videoFrames, onChange: setVideoFrames, min: 4, max: 30, unit: '帧',
              hint: S('她没指定时刻时均匀抽这么多帧，再拼成一张图给她看。9 帧是 3×3 的正方形；其他数量按行列自动排。范围 4–30：每帧都要单独取一次，30 帧会明显变慢，拼出来的图也会被压小。') }))),
        // 请求节奏（issue #5）：机房/服务器 IP 与家宽的风控阈值差别很大。
        // 这里放的是**网络环境参数**，不是她看什么、怎么想。
        group('请求节奏',
          '调慢能少被 B 站风控；云服务器上要更慢。真的被风控了（一直报错、或提示 412/请求过于频繁）：先把「两次请求最少隔多久」调到 2000–3000 毫秒，停一小时再试，不要连续重试。',
          h('div', { className: 'grid2' },
            Num({ label: '两次请求最少隔多久', value: biliMinGap, onChange: setBiliMinGap, min: 200, max: 120000, step: 100, unit: '毫秒',
              hint: '默认 800。云服务器/机房 IP 建议 2000–3000；被风控过就先调到 3000。' }),
            Num({ label: '随机多等', value: biliJitter, onChange: setBiliJitter, min: 0, max: 60000, step: 100, unit: '毫秒',
              hint: '每次再随机多等 0 到这么久；0 为不加。' }))),
        group('屏蔽',
          S('翻视频和点名看画面都管；最短时长只管列表，她点名要看的那条不查时长。'),
          h('div', { className: 'grid2' },
            Text({ label: '屏蔽关键词', value: avoidText, onChange: setAvoidText,
              placeholder: '恐怖，血腥，鬼畜', wide: true,
              hint: '标题、UP 主名或标签含这些词的跳过；逗号分隔。' }),
            Num({ label: '最短时长', value: avoidMinDur, onChange: setAvoidMinDur, min: 0, max: 3600, unit: '秒',
              hint: '列表里比这短的视频跳过；0 为不限。' }),
            Text({ label: 'up主黑名单', value: avoidMids, onChange: setAvoidMids,
              placeholder: '12345678，87654321', wide: true,
              hint: S('跳过这些 UP 主的视频（管哪几样见本组说明）。名单只在这里改，她自己拉黑不了。mid 是 B 站主页地址里那串数字。') }))),
        group('发评论',
          S('她用下面登录的号发评论，别人看得见。'),
          h('div', { className: 'grid2' },
            Toggle({ label: '允许在评论区说话', on: commentOn, onChange: setCommentOn,
              hint: '模型自己写评论内容，养成前期不建议开启，除非你想看到你的笨比大肥鱼出去给你丢人，到处发一些意义不明的评论。' }),
            Num({ label: '每天评论几条', value: commentPerDay, onChange: setCommentPerDay, min: 0, max: 10, unit: '条',
              hint: S('只能评她当天翻到过或看过画面的视频；0 为不发。范围 0–10：评论是打 B 站接口的对外动作，同一天发太多容易被限流甚至封号，建议 1–3 条。') }),
            Num({ label: '每天回复几条', value: commentReplyPerDay, onChange: setCommentReplyPerDay, min: 0, max: 10, unit: '条',
              hint: S('回别人在她评论下的话；回你的不计数。') }),
            Sel({ label: '查回复间隔', value: commentScanMin, onChange: setCommentScanMin, options: [5, 10, 15, 30, 60, 120, 360, 720],
              fmt: (v) => (Number(v) < 60 ? `${v} 分钟` : `${Number(v) / 60} 小时`),
              hint: S('隔这么久查一次她近 7 天评论下的新回复。') }),
            Toggle({ label: '允许回复别人', on: commentReplyTo, onChange: setCommentReplyTo,
              hint: S('关掉后回复照样转给她，但她回不了。') }),
            TimeRange({ label: '评论时段', from: commentFrom, to: commentTo, onFrom: setCommentFrom, onTo: setCommentTo,
              hint: '只在这个时段内能发评论和回复。' })),
          cm && commentOn ? h('p', { className: 'hint', style: { marginTop: '8px' } },
            `今天：发了 ${cm.usedToday}/${cm.perDay} 条，回了 ${cm.replyUsedToday}/${cm.replyPerDay} 条。`,
            // issue #62：断网时服务端根本没去问，0 条不等于「没有新回复」。
            // 「关着」按上面那颗开关的本地状态说：刚翻过、30 秒轮询还没回来时，卡片和开关不打架。
            // 刚打开、手上这份 /comment 还是关着时取的（cm.online === false），同样没去查，只是不说「关着」。
            !biliOn
              ? S(' 「允许她上网」关着，没去查新回复。')
              : cm.online === false
                ? S(' 上次刷新时「允许她上网」还关着，没去查新回复。')
                : cm.waitingCount
                  ? ` 还有 ${cm.waitingCount} 条新回复没转给${SELF_SHE}${cm.waitingOwnerCount ? `，其中 ${cm.waitingOwnerCount} 条是你回的` : ''}。`
                  : ' 没有新回复。') : null),
        group(S('有人 @ 她'),
          S('别人在动态或视频评论区 @ 她时，把这件事递给她；要不要去看、要不要回，由她自己判断。'),
          h('div', { className: 'grid2' },
            Toggle({ label: '收 B 站 @', on: atOn, onChange: setAtOn,
              hint: '要先用下面的号登录 B 站；隔几分钟去看一次消息中心。' }),
            Sel({ label: '查看间隔', value: atEveryMin, onChange: setAtEveryMin, options: [1, 2, 5, 10, 15, 30, 60],
              fmt: (v) => (Number(v) < 60 ? `${v} 分钟` : `${Number(v) / 60} 小时`),
              hint: S('主人 @ 的话，最多等这么久就会叫醒她。') }),
            Num({ label: '每天最多递几条', value: atPerDay, onChange: setAtPerDay, min: 0, max: 100, unit: '条',
              hint: '超出的留到明天，不丢。' }),
            Toggle({ label: '非主人的 @ 也递', on: atOthers, onChange: setAtOthers,
              hint: S('只递给她，不替她回；她看不看、回不回由她自己判断。') }),
            Toggle({ label: '主人 @ 时当场叫醒', on: atOwnerWake, onChange: setAtOwnerWake,
              hint: '算一次单独的叫醒，不占每天的叫醒次数。' })),
          atStatus ? h('p', { className: 'hint', style: { marginTop: '8px' } },
            `今天递了 ${atStatus.usedToday}/${atStatus.perDayMax} 条。`,
            `${SELF_SHE}今天主动回了别人 ${atStatus.repliedToOthers} 次。`,
            atStatus.online === false ? S(' 「允许她上网」关着，没去查。') : '') : null),
        group('领养人验证',
          S('填你自己的号，一般是大号：昵称用来在评论开头 @ 你，uid 用来认出你在她评论下的回复。它和下面登录用的号可以不是同一个。这两格要点「保存这两格」才存（「保存 cookie」会顺带存上填了的）；没存就去点测试、清除登录这些按钮，页面重读后会换回已存的值。'),
          // 旧版本（≤0.5.9）会把登录账号写进这两格，只有点「保存」才会重写；这里点出来，别让人以为是刷新丢的。
          owMid && ow?.account?.mid && String(owMid) === String(ow.account.mid)
            ? h('p', { className: 'warn' },
                '这两格现在跟下面登录的账号是同一个号，像是旧版本写进去的。改成你自己的 uid 和要 @ 的昵称，再点下面「保存这两格」。')
            : null,
          h('div', { className: 'grid2' },
            Text({ label: '你的 uid', value: owMid, onChange: setOwMid, placeholder: '数字，比如 12345678', wide: true,
              hint: S('主页地址里那串数字，用来认出你在她评论下的回复。') }),
            Text({ label: '要 @ 的 B 站昵称', value: owName, onChange: setOwName, placeholder: '评论里 @ 的就是这个名字', wide: true,
              hint: '要跟 B 站上显示的一字不差（带空格也照填）。没填就 @ 不出来——空的 @ 只是一串没人认领的字符。' }),
            Toggle({ label: '评论开头 @ 你', on: atOwner, onChange: setAtOwner,
              hint: S('只加在她发的评论上，回复不加；没填昵称就不 @。') })),
          // 这组自己的保存键（2026-11-06，用户反馈）：填完就地能存，不用再去下面 cookie 那栏找。
          h('div', { className: 'row', style: { marginTop: '8px', gap: '8px' } },
            h('button', { onClick: saveOwnerIdentity, disabled: busy === 'owid' },
              busy === 'owid' ? '保存中…' : '保存这两格'),
            h('span', { className: 'hint' }, 'uid 和昵称要点这里保存；空着的格子保留原值。'),
            owIdNote ? h('span', { className: 'dim' }, owIdNote) : null)),
        group('B 站登录',
          S('她发评论、回复用这个号，看画面时也会带上；建议用小号，不登录也能翻视频。'),
          // 登录过期的红条在页签顶部（tab === 'bili'），这里不重复放。
          // 两个入口：扫码是给人用的，粘贴是退路（扫码不顺利、或者想换个号）。
          // 用 .seg 而不是页签那套 .tabs/.tab——卡片里的切换不该长得像导航栏（2026-11-02）。
          h('div', { className: 'seg' },
            h('button', { className: owTab === 'qr' ? 'on' : '', onClick: () => setOwTab('qr') }, '手机扫码'),
            h('button', { className: owTab === 'cookie' ? 'on' : '', onClick: () => setOwTab('cookie') }, '粘贴 cookie')),

          h('div', { className: 'dim', style: { marginBottom: '8px' } },
            ow?.hasCookie
              ? `已存${ow?.account?.name ? `，登录账号：${ow.account.name}${ow.account.mid ? `（uid ${ow.account.mid}）` : ''}` : '（点下面的「测试 cookie 能不能说话」认一下是哪个账号）'}${ow.hasCsrf ? '' : '，但少了 bili_jct（不能发评论）'}。换一份就重新登。`
              : '还没存。'),

          owTab === 'qr'
            ? h('div', null,
              h('p', { className: 'hint', style: { margin: '0 0 8px' } },
                '用手机 B 站扫码；确认是哪个号后点「就是这个号，保存」才会存下，中途关掉不存。'),
              h('div', { className: 'row' },
                h('button', { onClick: startQr, disabled: qrBusy },
                  qrBusy ? '生成中…' : qr ? '再换一张码' : '用手机扫码登录'),
                h('span', { className: 'hint' }, '码 3 分钟内有效；过期了点浮层里的「刷新」。'),
                // 生成失败时这一行是唯一能看见的原因（浮层会同时打开），别再写成灰色小字。
                qrNote ? h('span', { className: 'qrerr', style: { margin: 0 } }, qrNote) : null))
            : h('div', null,
              h('p', { className: 'hint', style: { margin: '0 0 8px' } },
                '存好后不回显：输入框空着不代表没存，以上面那行为准。'),
              h('textarea', {
                rows: 3,
                value: owCookie,
                placeholder: 'SESSDATA=...; bili_jct=...',
                onChange: (e) => setOwCookie(e.target.value),
              }),
              h('div', { className: 'hint', style: { whiteSpace: 'pre-wrap', marginTop: '6px' } },
                String(ow?.hint ?? '').split('\\n').map((line, i) => h('div', { key: i }, line))),
              h('div', { className: 'row', style: { marginTop: '8px' } },
                h('button', { onClick: saveOwnerCard, disabled: busy === 'owner' },
                  busy === 'owner' ? '保存中…' : '保存 cookie'),
                h('span', { className: 'hint' }, '会顺带存上面填了的 uid 和昵称；只改那两格，点上面那组里的「保存这两格」。'))),

          h('div', { className: 'row', style: { marginTop: '8px' } },
            owNote ? h('span', { className: 'dim' }, owNote) : null,
            // 测试键原来只长在「粘贴 cookie」页签里（issue #52）：扫码登进来的人
            // 想看「这份 cookie 还能不能说话」得先翻页签，上面那行「点测试认一下是哪个账号」
            // 更是指向一颗不在当前页签上的按钮。挪到两组共用的这一行，两个页签都点得到。
            ow?.hasCookie
              ? h('button', { onClick: testOwner, disabled: busy === 'owtest' },
                busy === 'owtest' ? '测试中…' : '测试 cookie 能不能说话')
              : null,
            ow?.hasCookie
              ? h('button', {
                disabled: busy === 'owclear',
                onClick: () => {
                  if (!window.confirm(S('清掉登录？之后她就不能发评论了，要重新登。'))) return
                  clearLogin()
                },
              }, busy === 'owclear' ? '清除中…' : '清除登录')
              : null,
            ow?.hasCookie
              ? h('span', { className: 'hint' }, '测试只查这份 cookie 登的是哪个号，不改已存的 cookie、uid 和昵称；上面两格没存的会换回已存的值。')
              : null)),

        // ---- 以前看了什么（视频观看历史，分页） ----
        groupFull('看过的视频',
          // 三种关系分开说（2026-11-24，用户 m01923）：以前只剩「看过画面」一种标，
          // 另外两类（她自己点开读过、自动逛时只是翻到过）在列表里长得一样，只能猜。
          S('按天从近到远，点卡片打开原视频。「看过画面」是抽帧看过的，「点开读过」是她自己点开的，「只是翻到过」是自动逛时翻到的。'),
          h('div', { className: 'grid2', style: { marginBottom: '6px' } },
            Text({ label: '找一条', value: histQ,
              onChange: (v) => { setHistQ(v); setHistPage(0); searchHist(v) },
              placeholder: '标题 / UP 名 / BV 号',
              hint: '在整段记录里找；空格分开的每个词都要对上。' }),
            Sel({ label: '查多久的记录', value: histDays,
              onChange: pickHistDays,
              options: HIST_DAYS_OPTIONS,
              fmt: (v) => `${v} 个有记录的日子`,
              hint: '按有记录的日子数，不按日历：没上网的日子不占数。只是查询范围，不会删记录；改完立刻重列，下次打开还记得。' })),
          // 一份记录都没有的时候不摆「挑一天」：点开是一屏全灰的月历（第 4 条）。
          histDates.length ? h('div', { className: 'row', style: { alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' } },
            h('button', {
              disabled: histBusy,
              onClick: () => {
                setHistOpen(!histOpen)
                if (!histOpen) setHistMonth(calMonthOf(histPick || histDates[0]))
                setHistPage(0)
              },
            }, histOpen ? '收起日子' : '挑一天'),
            histPick ? h('span', { className: 'tag' }, `只看 ${histPick}`) : null,
            histFiltered
              ? h('button', {
                onClick: () => {
                  // 清筛选也要把服务端那份重读回来：词是在后端筛的，光清本地状态列表还是空的。
                  if (histQTimer.current) { clearTimeout(histQTimer.current); histQTimer.current = null }
                  histQRef.current = ''
                  setHistQ('')
                  setHistPick('')
                  setHistOpen(false)
                  setHistHint('')
                  setHistPage(0)
                  void readHist(histDaysRef.current, '')
                },
              }, '清掉筛选')
              : null,
            h('span', { className: 'dim' }, histErr ? '没读到'
              : histBusy ? '正在读…'
                : histFiltered
                  ? `共 ${histDayCount} 天 · 对上的 ${histTotal} 条 / 这段一共 ${histAll} 条`
                  : `共 ${histDayCount} 天 · ${histAll} 条`)) : null,
          // 取数期间、手写的日子没有记录时，都要有一句人话（第 5 条）。
          histHint ? h('p', { className: 'hint' }, histHint) : null,
          // 挑日子用和数据页同一块月历（calPicker，见 00-shell.js）：
          // 有记录的那天能点，没有的灰着——灰格子不是加载失败，是那天没上网。
          histOpen && histDates.length
            ? calPicker({
              days: histDates,
              month: histMonth,
              picked: histPick,
              busy: histBusy,
              setMonth: setHistMonth,
              onPick: (d) => { setHistPick(d); setHistOpen(false); setHistPage(0) },
              onMiss: (d) => setHistHint(`${d} 这一天没有记录（那天没上网）。`),
              emptyTitle: S('这一天没有记录——没上网就没有这一条。'),
              haveTitle: S('这一天有记录，点开只看这天的。'),
              inputTitle: S('知道哪天就写上，比如 2026-11-20。'),
              prevTitle: S('往前一个月。'),
              nextTitle: S('往后一个月。'),
              recentTitle: S('回到最近有记录的那个月。'),
            })
            : null,
          // 当前选的天数没读到（histErr）：手上那份不是这个天数的，一条都不摆
          histErr || !histFlat.length || !histFound.length
            ? h('p', { className: 'empty' }, histErr
              ? `这段时间的记录没读到，不是没有记录。换个天数，或者过一会儿再选一次。（${histErr}）`
              : String(histQ || '').trim() && !histFound.length
                ? '这段记录里没有对得上的——换个词，或者把日子放宽一点。'
                : histPick
                  ? `这一天没有记录（${histPick}）。把日子放宽，或者清掉筛选。`
                  : (histBusy ? '正在读…' : '还没有记录。'))
            : h('div', { className: 'histdays', ref: histListRef }, histPageGroups.map((g) => {
              const dayAll = histDayTotal.get(g.date) || g.items.length
              return h('section', { key: `day|${g.date}`, className: 'histday' },
                h('div', { className: 'histdayhd' },
                  h('b', null, g.date.slice(5)),
                  h('span', null, g.items.length < dayAll
                    ? `本页 ${g.items.length} / 共 ${dayAll} 条`
                    : `${g.items.length} 条`),
                  // 一天刷满几十条时会连着翻好几页；从这一页直接收窄到这一天，不用再开月历。
                  h('button', {
                    style: {
                      marginLeft: 'auto', height: '22px', padding: '0 8px',
                      fontSize: '11.5px', borderRadius: '6px',
                    },
                    onClick: () => { setHistPick(g.date); setHistOpen(false); setHistPage(0) },
                  }, '只看这天')),
                h('div', { className: 'histgrid' }, g.items.map((it) => h('a', {
                  key: `${g.date}|${it.bvid}`,
                  className: 'histcard',
                  href: it.url,
                  target: '_blank',
                  rel: 'noreferrer',
                  title: esc(it.title) || it.bvid,
                },
                  // 封面缺了就把 img 藏掉，外面那格按 16:9 留着灰底，卡片高度不会跟着抖。
                  h('span', { className: 'histcoverwrap' },
                    h('img', {
                      className: 'histcover',
                      src: `${API}/cover/${it.bvid}`,
                      alt: '',
                      loading: 'lazy',
                      onError: (e) => { e.currentTarget.style.display = 'none' },
                    })),
                  h('span', { className: 'histbody' },
                    h('span', { className: 'histtitle' }, esc(it.title) || it.bvid),
                    h('span', { className: 'histsub' },
                      // 2026-10-30：真的抽帧看过画面的那几条要能一眼认出来，
                      // 否则它跟"只扫了眼标题"在列表里长得一样（客户反馈的原点）。
                      // 2026-11-24（用户 m01923）：三类分开标，「看过画面」不再吃掉另两类的区别。
                      h('span', { className: `tag histhow ${it.how}` }, histHow(it.how)),
                      it.up ? h('span', { className: 'tag histup' }, esc(it.up)) : null))))))
            })),
          histPages > 1
            ? h('div', { className: 'row', style: { marginTop: '10px' } }, histPager)
            : null,
          // 今日概览并进这里，不再单开一张卡（原来「今天看了什么」和「以前看过什么」是两次重复）
          // 2026-10-30：三个数分开报——看过画面 / 翻到过 / 递过来还没看。
          // 原来只有一个「累计看过 M 条」，把三件事算成一个数，才有的客户反馈。
          // issue #62：browse.enabled 只是「自动逛」。「允许她上网」关着时她自己也出不去，
          // 不能再说「她自己临时去看不受影响」。这句说的是她现在能不能出门，按上面那颗开关的
          // 本地状态判（停手 700 毫秒就存盘），不等 /browse 的 30 秒轮询，免得和开关说反。
          !browse ? null
            : !browse.enabled ? h('p', { className: 'hint' }, !biliOn
              ? S('今天没开自动逛；「允许她上网」也关着，她自己也打不开视频。')
              : S('今天没开自动逛（她自己临时去看不受影响）。'))
            : h('p', { className: 'hint', style: { marginTop: '8px' } },
                `今天：自动逛了 ${browse.usedToday} / ${browse.perDay} 次，一次 ${browse.topN} 条；`
                + `其中真的看了画面 ${browse.watchedCount ?? 0} 条、只翻到过 ${browse.glancedCount ?? 0} 条`
                + `${(browse.handed ?? []).length ? `、你递过来还没看 ${browse.handed.length} 条` : ''}。`
                + (!biliOn ? S('「允许她上网」关着，她自己打不开视频。') : ''))),
        )

      // ---------------------------- 记忆 ----------------------------
      // 把「这一轮她读到的身份文档」导出成一份文件（2026-11-13，用户 m04163）。
      // 只读：读账本、写 out/turn-<时间戳>.md，不改事件流、不进她的提示词；用来回答「她为什么没提到那件事」——身份文档有字数上限，超了是整段不塞。
      // 用 function 声明而不是 const 箭头：这颗按钮挂在「说话」那一组上，而那一组在源码里排得比这里靠前——const 会撞上暂时性死区，整页都渲染不出来。
      async function runTurnExport() {
        setExportBusy(true)
        try { const r = await jpost('/turn/export', {}); setExportNote(r?.ok ? `已写到 ${r.file}（用了 ${r.used} / ${r.budget} 字${r.dropped?.length ? `，裁掉 ${r.dropped.length} 段` : '，没有段被裁'}）` : `没导成：${r?.why || '未知原因'}`) } catch (e) { setExportNote(`没导成：${String(e?.message || e)}`) } finally { setExportBusy(false) }
      }
      const setAP = (patch) => setArchivePanel((p) => ({ ...p, ...patch })); const runArchiveBusy = async (fn) => { setAP({ busy: true }); try { await fn() } catch (e) { setAP({ msg: `操作失败：${String(e?.message || e)}` }) } finally { setAP({ busy: false }) } } // 中途失败也要把 busy 放下来，否则按钮一直灰着。
      const archiveMB = (n) => `${(Number(n || 0) / 1024 / 1024).toFixed(1)} MB`
      // 2026-12-18（审计 3F G24-07）：keepMsg 用于「操作完顺手刷新」，别把操作结果提示冲掉。
      async function loadArchiveUsage(keepMsg = false) { try { const usage = await jget('/archive/usage'); setAP(keepMsg ? { usage } : { usage, msg: '' }) } catch (e) { if (!keepMsg) setAP({ msg: `读取占用失败：${String(e?.message || e)}` }) } }
      async function openArchiveDir() { try { const r = await jpost('/archive-open', {}); setAP({ msg: r?.ok ? '' : (r?.error || '打不开文件夹，路径可以选中复制。') }) } catch (e) { setAP({ msg: `打不开文件夹：${String(e?.message || e)}` }) } }
      async function scanArchive(keepMsg = false) { setAP(keepMsg ? { busy: true } : { busy: true, msg: '正在找旧会话…' }); try { const r = await jget('/archive/candidates?limit=100'); setAP(keepMsg ? { candidates: Array.isArray(r?.candidates) ? r.candidates : [], selected: {}, busy: false } : { candidates: Array.isArray(r?.candidates) ? r.candidates : [], selected: {}, busy: false, msg: '' }) } catch (e) { if (!keepMsg) setAP({ busy: false, msg: `读取候选失败：${String(e?.message || e)}` }) } }
      async function pollArchiveJob(id) {
        try {
          const r = await jget(`/archive/import/${encodeURIComponent(id)}`)
          if (!r?.ok || !r.job) { setAP({ busy: false, job: null, msg: r?.error || '导入任务不见了' }); return }
          setAP({ job: r.job, busy: r.job.status === 'running' })
          if (r.job.status === 'running') { setTimeout(() => pollArchiveJob(id), 700); return }
          const doneMsg = r.job.status === 'cancelled' ? '已取消；已经写进去的原文不会删。' : '导入结束。' // 先等两个刷新都完成，再放终态提示。
          await Promise.all([loadArchiveUsage(true), scanArchive(true)])
          setAP({ busy: false, msg: doneMsg })
        } catch (e) { setAP({ busy: false, msg: `读取导入进度失败：${String(e?.message || e)}` }) }
      }
      async function startArchiveImport() {
        const ids = Object.keys(archivePanel.selected || {}).filter((k) => archivePanel.selected[k])
        if (!ids.length) { setAP({ msg: '先勾选要导入的旧会话。' }); return }
        setAP({ busy: true, msg: '正在启动导入…' })
        try { const r = await jpost('/archive/import', { sessionIds: ids, scene: archivePanel.scene || 'auto' }); if (!r?.ok) { setAP({ busy: false, msg: r?.error || '导入没启动' }); return }; setAP({ job: r.job, msg: '' }); pollArchiveJob(r.job.id) } catch (e) { setAP({ busy: false, msg: `启动导入失败：${String(e?.message || e)}` }) }
      }
      async function cancelArchiveImport() {
        const id = archivePanel.job?.id; if (!id) return
        try { await jpost(`/archive/import/${encodeURIComponent(id)}/cancel`, {}) } catch { /* 下一轮会看到状态 */ }
      }
      async function rebuildArchiveIndex() {
        setAP({ busy: true, msg: '正在重建索引…' })
        try { const r = await jpost('/archive/rebuild', {}); if (!r?.ok) { setAP({ busy: false, msg: r?.error || '重建失败' }); return }; await loadArchiveUsage(true); setAP({ busy: false, msg: `索引重建好了：${r.frameCount} 条原文。` }) } catch (e) { setAP({ busy: false, msg: `重建失败：${String(e?.message || e)}` }) }
      }
      const doctorText = (x) => ({
        'bad-lines': `有 ${x.count} 行读不出来（文件可能被截断；原文不会删）`,
        'duplicate-ids': `有 ${x.count} 条重复 id（查询会去重；重建索引能修）`,
        'missing-fields': `有 ${x.count} 条旧帧缺字段（不影响读）`,
        'index-missing': '索引还没建，点「重建索引」',
        'index-version': `索引版本 ${x.version}，当前需要 ${x.expected}`,
        'state-frames': `计数对不上：state 记 ${x.state} 条，实际 ${x.actual} 条`,
        'state-seq': `会话 ${x.sessionId} 的序号落后：state ${x.state}，实际 ${x.actual}`,
        'pending-unmerged': '有还没并进索引的新原文',
        'read-only-writer': '另一个实例正在写，这个实例只读',
      }[x.code] || x.code)
      async function runArchiveDoctor() {
        setAP({ busy: true, msg: '正在自检…', doctor: null })
        try { setAP({ busy: false, doctor: await jget('/archive/doctor'), msg: '' }) } catch (e) { setAP({ busy: false, msg: `自检失败：${String(e?.message || e)}` }) }
      }
      // 补当前这间房：dry-run / 确认写入在 13-tab-archive-backfill.js（分片行数上限）。
      // 只下一个扁平 JSONL：旁边那份清单记的是分片路径，和它配不上，留着只会让人误会（2026-12-08，用户 m01020）。
      function exportArchive() { const a = document.createElement('a'); a.href = `${API}/archive/export`; a.download = ''; document.body.appendChild(a); a.click(); a.remove(); setAP({ msg: '已开始下载 dsh-fish-archive.jsonl，在浏览器的下载里。' }) }
      // 还原不依赖 prompt：桌面宿主没有输入框，按钮会变成静默失败（2026-12-08，用户 m00909）。
      function toggleRestorePanel() { setAP({ restoreOpen: !archivePanel.restoreOpen, restorePreview: null, msg: '' }) }
      async function pickRestoreDir(which) {
        try { const p = globalThis.__DSH_DIRECTORY_PICKER__; if (!p || typeof p.pick !== 'function') { setAP({ msg: '这里打不开文件夹选择器，把完整路径粘进框里也行。' }); return } const dir = await p.pick(); if (dir) setAP(which === 'source' ? { restoreSource: String(dir) } : { restoreTarget: String(dir) }) } catch (e) { setAP({ msg: `打开选择器失败：${String(e?.message || e)}` }) }
      }
      async function restoreDryRun() {
        const sourcePath = String(archivePanel.restoreSource || '').trim(), targetRoot = String(archivePanel.restoreTarget || '').trim()
        if (!sourcePath || !targetRoot) { setAP({ msg: '备份文件夹和空目录都要先选好。' }); return }
        setAP({ busy: true, msg: '正在预检…', restorePreview: null })
        try {
          const d = await jpost('/archive/restore', { sourcePath, targetRoot, dryRun: true }) // 先预检再让用户点确认：选错目录只能手动删（2026-12-08，用户 m11860）。
          if (!d?.ok) { setAP({ busy: false, msg: d?.error || '预检失败' }); return }
          setAP({ busy: false, restorePreview: { ...d, sourcePath, targetRoot }, msg: '' })
        } catch (e) { setAP({ busy: false, msg: `预检失败：${String(e?.message || e)}` }) }
      }
      async function restoreCommit() {
        const p = archivePanel.restorePreview; if (!p) return
        setAP({ busy: true, msg: '正在还原…' })
        try {
          const r = await jpost('/archive/restore', { sourcePath: p.sourcePath, targetRoot: p.targetRoot, dryRun: false })
          setAP({ busy: false, restorePreview: null, msg: r?.ok ? `还原好了：${r.written} 条原文写进 ${p.targetRoot}；跳过重复 ${r.duplicates} 条、校验失败 ${r.skipped} 个文件。` : (r?.error || '还原失败') })
        } catch (e) { setAP({ busy: false, msg: `还原失败：${String(e?.message || e)}` }) }
      }
      const archiveDayOf = (ms) => {
        const d = new Date(Number(ms) || 0)
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
      }
      function closeArchiveCandidates() { setAP({ candidates: null, selected: {}, dateFrom: '', dateTo: '', rangeAnchor: '', calOpen: false, msg: '' }) }
      function selectArchiveRange(from, to) {
        const lo = from <= to ? from : to
        const hi = from <= to ? to : from
        setArchivePanel((p) => {
          const selected = {}
          for (const c of (p.candidates || [])) {
            if (c.current) continue
            const day = archiveDayOf(c.mtime)
            if (day >= lo && day <= hi) selected[c.sessionId] = true
          }
          const n = Object.keys(selected).length
          return { ...p, dateFrom: lo, dateTo: hi, rangeAnchor: lo, selected, calOpen: false, msg: `已按日期选中 ${n} 个会话。` }
        })
      }
      function selectAllArchive() {
        setArchivePanel((p) => {
          const selected = {}
          for (const c of (p.candidates || [])) if (!c.current) selected[c.sessionId] = true
          return { ...p, dateFrom: '', dateTo: '', rangeAnchor: '', selected, calOpen: false, msg: `已选中 ${Object.keys(selected).length} 个会话。` }
        })
      }
      function clearArchiveSelection() {
        setAP({ selected: {}, dateFrom: '', dateTo: '', rangeAnchor: '', calOpen: false, msg: '已清空勾选。' })
      }
      function pickArchiveDay(day) {
        const p = archivePanel
        if (!p.rangeAnchor || (p.dateFrom && p.dateTo)) {
          setAP({ dateFrom: day, dateTo: '', rangeAnchor: day, selected: {}, msg: '再点一天作为结束；同一天也可以。' })
          return
        }
        const lo = day < p.rangeAnchor ? day : p.rangeAnchor
        const hi = day < p.rangeAnchor ? p.rangeAnchor : day
        selectArchiveRange(lo, hi)
      }
      function archiveCalendar() {
        const candidates = archivePanel.candidates || []
        const latest = candidates[0]?.mtime ? archiveDayOf(candidates[0].mtime) : ''
        const month = /^\d{4}-\d{2}$/.test(String(archivePanel.calMonth || ''))
          ? archivePanel.calMonth
          : (calMonthOf(archivePanel.dateFrom) || calMonthOf(latest) || calMonthOf(archiveDayOf(Date.now())))
        const first = /^\d{4}-\d{2}$/.test(month)
          ? new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1)
          : null
        const lead = first ? (first.getDay() + 6) % 7 : 0
        const total = first ? new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate() : 0
        const cells = []
        for (let i = 0; i < lead; i += 1) cells.push(h('span', { key: `pad${i}`, style: calCell }))
        for (let d = 1; d <= total; d += 1) {
          const day = `${month}-${String(d).padStart(2, '0')}`
          const inRange = archivePanel.dateFrom && archivePanel.dateTo
            && day >= archivePanel.dateFrom && day <= archivePanel.dateTo
          const edge = day === archivePanel.dateFrom || day === archivePanel.dateTo
          cells.push(h('button', {
            key: day,
            disabled: archivePanel.busy,
            title: edge ? '点这一天重新开始选范围' : '点这一天作为开始或结束',
            onClick: () => pickArchiveDay(day),
            style: {
              ...calCell,
              background: inRange ? 'rgba(127,127,127,.16)' : undefined,
              borderColor: edge ? 'var(--dsw-alias-state-business-primary)' : undefined,
              fontWeight: edge ? 600 : undefined,
            },
          }, String(d)))
        }
        return h('div', {
          className: 'calwrap',
          style: {
            display: 'inline-block', marginTop: '6px', padding: '8px 10px',
            border: '1px solid rgba(128,128,128,.28)', borderRadius: '8px',
          },
        },
          h('div', { className: 'row', style: { alignItems: 'center', flexWrap: 'wrap', gap: '6px' } },
            h('button', { disabled: archivePanel.busy || !month, onClick: () => setAP({ calMonth: calShiftMonth(month, -1) }) }, '‹'),
            h('span', { style: { minWidth: '86px', textAlign: 'center' } }, calMonthTitle(month)),
            h('button', { disabled: archivePanel.busy || !month, onClick: () => setAP({ calMonth: calShiftMonth(month, 1) }) }, '›'),
            h('button', { disabled: archivePanel.busy || !latest, onClick: () => setAP({ calMonth: calMonthOf(latest) }) }, '最近')),
          h('div', {
            className: 'cal',
            style: { display: 'grid', gridTemplateColumns: 'repeat(7, 30px)', gap: '2px', marginTop: '6px', alignItems: 'center' },
          },
            ...CAL_WEEK.map((w) => h('span', { key: w, className: 'dim', style: { ...calCell, height: '20px', lineHeight: '20px' } }, w)),
            ...cells))
      }
      function archiveDateFilter() {
        const today = archiveDayOf(Date.now())
        const daysAgo = (n) => archiveDayOf(Date.now() - n * 86400000)
        return h('div', {
          style: { margin: '6px 0', padding: '8px', border: '1px solid rgba(127,127,127,.18)', borderRadius: '8px' },
        },
          h('div', { className: 'row', style: { alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h('span', { className: 'hint' }, S('按时间选')),
            h('input', {
              type: 'date', value: archivePanel.dateFrom || '', style: { maxWidth: '150px' },
              title: '起始日期',
              onChange: (e) => {
                const v = calReadDay(e.target.value)
                if (!v) return
                if (archivePanel.dateTo) selectArchiveRange(v, archivePanel.dateTo)
                else setAP({ dateFrom: v, rangeAnchor: v })
              },
            }),
            h('span', { className: 'hint' }, '—'),
            h('input', {
              type: 'date', value: archivePanel.dateTo || '', style: { maxWidth: '150px' },
              title: '结束日期',
              onChange: (e) => {
                const v = calReadDay(e.target.value)
                if (!v) return
                if (archivePanel.dateFrom) selectArchiveRange(archivePanel.dateFrom, v)
                else setAP({ dateTo: v, rangeAnchor: v })
              },
            }),
            h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => selectArchiveRange(daysAgo(6), today) }, S('近 7 天')),
            h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => selectArchiveRange(daysAgo(29), today) }, S('近 30 天')),
            h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: selectAllArchive }, S('全部')),
            h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: clearArchiveSelection }, S('清空')),
            h('button', {
              className: 'ghost', disabled: archivePanel.busy,
              onClick: () => setAP({ calOpen: !archivePanel.calOpen, calMonth: archivePanel.calMonth || calMonthOf(archivePanel.dateFrom) || calMonthOf(today) }),
            }, S(archivePanel.calOpen ? '收起日历' : '日历选范围'))),
          h('p', { className: 'hint', style: { margin: '4px 0' } },
            archivePanel.dateFrom
              ? `已选时间：${archivePanel.dateFrom}${archivePanel.dateTo ? ` — ${archivePanel.dateTo}` : '（再选结束日）'}`
                + ` · 已勾选 ${Object.values(archivePanel.selected || {}).filter(Boolean).length} 个`
              : S('点日期或日历选一段；选完会直接勾上范围内、除当前书房外的会话。')),
          archivePanel.calOpen ? archiveCalendar() : null)
      }
      const memoryPage = h('div', { className: 'page' }, h(MemoryProviderControl, { backend: state?.config?.memory?.backend }),
        group('会话与身份',
          S('会话聊多久换新，换的时候带几轮原话，她每轮读到的身份段多长。'),
          h('div', { className: 'grid2' },
            Num({ label: '聊满多少轮换新会话', value: rotateAfter, onChange: setRotateAfter, min: 0, max: 500, unit: '轮',
              hint: S('聊满这个轮数之后，还要等一次停顿才换：最后一句话过去 20 分钟没人接，下一轮开头换新会话；如果一直连着聊，最多再延 10 轮强制换。所以换房总落在对话的缝隙里，不会从话中间切开。默认 120。0 = 永不换——那条会话会一直聊到宿主上下文撑不住为止，之后这一轮会直接失败（不会自动换）。换的时候带过去的是最近几轮原话（「上次我们说到这」）和还挂着的事，带几轮由下面那一项决定；身份段本来每轮都有，不用另带。') }),
            // 2026-11-17 用户 m04639：A+C。carry 真的决定摆几轮，设置用档位而不是裸数字；
            // 2026-12-08 用户 m10625：改成上限。固定 8～9 槽之后还有余量才继续往前找，
            // 所以 6/12 不是“硬摆 6/12 轮”，而是“最多 6/12 轮，整页 2000 字先顶住”。
            Sel({ label: '换新会话时最多带几轮原话',
              value: carryTurns,
              onChange: (v) => setCarryTurns(Number(v)),
              options: [...new Set([0, 3, 6, 12, Number(carryTurns)])].filter((v) => Number.isFinite(v)).sort((a, b) => a - b),
              fmt: (v) => `${Number(v)} 轮`,
              hint: S('0 = 不带；1 只带刚才，2–3 再往前补；4 起固定摆 8～9 槽：刚才 1 轮 + 我做到哪 3 条 + 对话 3 条（你 2、群友 1）+ 还挂着 2 条，还有余量再往前找原话。整页最多 2000 字，短句多带、长句少带。带得越多，第一轮越贵，也越容易接着旧话题说；更早的事用 her_archive 翻。') }),
            Num({ label: '身份段字数', value: docBudget, onChange: setDocBudget, min: 1800, max: 8000, step: 100, unit: '字',
              hint: S('管「你是谁、这些天、判断、认识的人」这部分的字数，不含工具说明和固定尾段。默认 3800：现在约用 3300，留 400–500 给新判断；超了先省次要段，不删事件。1800 会丢段，8000 以上只是多付 token。') }))),
        group(S('她怎么看见自己'),
          S('一句是最近说过的话，一份是这一阵站住的东西。都只给她自己看，不改判断。'),
          h('div', { className: 'grid2 two' },
            Toggle({ label: S('最近说过的一句话'), on: echoOn,
              onChange: (v) => { setEchoOn(v); patchGroup('memory', { echo: v }) },
              hint: S('身份段末尾摆一句她自己说过、但没认领的话，最多 1 条、21 天内。关掉只是不再摆，那些话仍在账本里，她用 her_recall 翻得到。') }),
            Toggle({ label: S('这一阵的她（只读）'), on: soulOn,
              onChange: (v) => { setSoulOn(v); patchGroup('soul', { enabled: v }) },
              hint: S('打开后多一个 her_soul：隔了几天、换了房、接不上时，她自己看一眼「站住什么、最近怎么看、下次先接什么」。只读，不改判断、不进身份段、不写新账。关着时她不知道有这个工具。') }))),
        group(S('她留下的记录'),
          S('她愿意留才留；不写也不影响记忆和判断。'),
          h('div', { className: 'grid2 two' },
            Toggle({ label: S('日记里带一句心情'), on: moodOn,
              onChange: (v) => { setMoodOn(v); patchGroup('mood', { enabled: v }) },
              hint: S('她写日记时可以顺手标一个主类：怕 / 想要 / 气 / 羞 / 松 / 说不清。只作她自己的记录，不进判断、不进身份段；一天最多一条。') }),
            Toggle({ label: S('记下一个画面'), on: sceneOn,
              onChange: (v) => { setSceneOn(v); patchGroup('scene', { enabled: v }) },
              hint: S('打开后多一个 her_scene：一个物件、一句原话、一个动作，30–80 字。只作她自己的记录，不进判断；平时翻回忆不会混进来，要专门找才看得到。') }))),
        group(S('对话原文（本地跨会话记忆）'),
          S('每一轮对话都留一份原文，她能按需回查；是聊天记录，不是人物记忆，也不进身份段。'),
          h('div', { className: 'grid2 two' },
            Toggle({ label: S('记下对话原文'), on: archiveOn,
              onChange: async (v) => {
                setArchiveOn(v)
                if (!v) { await patchGroup('archive', { enabled: false }); return }
                await patchGroup('archive', { enabled: true })
              },
              hint: S('打开后，每一轮对话都留一份原文档案，她可以用 her_archive 按词/日期回查。只记说过的话和做过的工具动作，不记思考过程；凭据写入前会抹掉。默认关。') }),
            Toggle({ label: S('群聊房也存原文'), on: archiveGroupOn,
              onChange: (v) => { setArchiveGroupOn(v); patchGroup('archive', { includeGroup: v }) },
              hint: S('默认只存书房和私聊；打开后群聊房的逐轮原文也进档案（这是聊天记录，不是人物记忆）。群友的话会一起留在本机，撤回不了，只停新的。') })),
          h('div', { style: { marginTop: '8px' } }, Toggle({ label: S('旧房默认按书房导入'), on: archivePanel.oldAsDesk === true, onChange: (v) => { setAP({ oldAsDesk: v }); patchGroup('archive', { oldImportAsDesk: v }) }, hint: S('旧会话没有来源时按书房算；旧群房也没有来源，确认这批全是书房再开。默认关。') })),
          h('div', { style: { marginTop: '8px' } }, archiveBackfillToggle(archivePanel, setArchivePanel, (v) => patchGroup('archive', { backfillCurrent: v }), Toggle)),
          h('div', { style: { marginTop: '8px' } },
            archivePanel.usage?.writer && archivePanel.usage.writer.ok === false
              ? h('p', { className: 'hint', style: { color: '#c0562f' } }, S(archivePanel.usage.writer.reason || '另一个实例正在写档案；这个实例只读。')) : null,
            archiveOn && !archiveHearEveryAdjusted
              ? h('div', { style: { margin: '8px 0', padding: '10px', border: '1px solid rgba(127,127,127,.35)', borderRadius: '8px' } },
                h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, S('先说明白：档案和「记你原话的间隔」有重叠')),
                h('p', { className: 'hint', style: { margin: '4px 0' } }, S('档案会逐句保存每一轮对话的原文（包括当前这一间），只存在本机；不主动翻 her_archive 时看不到。')),
                h('p', { className: 'hint', style: { margin: '4px 0' } }, S('「记你原话的间隔」是把你的原话抽样写进事件流，平时回忆时可能用到；两个都开，你的原话会各存一份。')),
                h('div', { className: 'row', style: { gap: '8px', flexWrap: 'wrap', marginTop: '8px' } },
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => runArchiveBusy(async () => { setHearEvery(0); await patchGroup('memory', { hearEvery: 0 }); setArchiveHearEveryAdjusted(true); await patchGroup('archive', { enabled: true, hearEveryAdjusted: true }); await loadArchiveUsage() }) }, S('开档案，并把间隔设为 0（推荐）')),
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => runArchiveBusy(async () => { setArchiveHearEveryAdjusted(true); await patchGroup('archive', { enabled: true, hearEveryAdjusted: true }); await loadArchiveUsage() }) }, S('保留间隔，只开档案')),
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => runArchiveBusy(async () => { setArchiveOn(false); await patchGroup('archive', { enabled: false }) }) }, S('先不开'))))
              : null,
            archiveOn && archiveHearEveryAdjusted && archivePanel.usage?.provider?.needsChoice
              ? h('div', { style: { margin: '8px 0', padding: '10px', border: '1px solid rgba(127,127,127,.35)', borderRadius: '8px' } },
                h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, S('检测到 trillion-context')),
                h('p', { className: 'hint', style: { margin: '4px 0' } },
                  S('它现在也能被 her_archive 只读检索（要指定房间、只分她/不是她）。可以只用本地、只用 trillion，或两个都存；两个都存时查原文仍用本地，不合并两边结果。')),
                h('div', { className: 'row', style: { gap: '8px', flexWrap: 'wrap' } },
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => runArchiveBusy(async () => { await patchGroup('archive', { provider: 'native' }); await loadArchiveUsage() }) }, S('只用本地（推荐）')),
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => runArchiveBusy(async () => { await patchGroup('archive', { provider: 'trillion' }); await loadArchiveUsage() }) }, S('只用 trillion')),
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => runArchiveBusy(async () => { await patchGroup('archive', { provider: 'auto', trillionChoice: 'both' }); await loadArchiveUsage() }) }, S('两个都存（本地 + trillion）'))),
                h('p', { className: 'hint', style: { margin: '6px 0 0' } },
                  S('选「先用本地」时，建议先在插件页关掉 trillion，或不要放行它的检索工具，避免两个工具重复。我们不自动改第三方插件的工具白名单。')))
              : null,
            Sel({ label: '原文从哪儿来', value: (() => { const p = archivePanel.usage?.provider || {}; return p.mode === 'native' ? 'native' : p.mode === 'trillion' ? 'trillion' : p.choice === 'both' ? 'both' : p.choice === 'local' ? 'native' : 'auto' })(),
              onChange: async (v) => {
                setAP({ provider: v })
                const patch = v === 'both' ? { provider: 'auto', trillionChoice: 'both' } : v === 'auto' ? { provider: 'auto', trillionChoice: 'unset' } : { provider: v }
                await patchGroup('archive', patch); loadArchiveUsage()
              },
              options: ['auto', 'native', 'trillion', 'both'],
              fmt: (v) => v === 'auto' ? '自动（推荐）' : v === 'native' ? '只用本地' : v === 'trillion' ? '只用 trillion' : '两个都存（本地 + trillion）',
              hint: S('自动：本机没检测到 trillion 时写本地；检测到会先停写，等你在下面的「检测到 trillion-context」里选一种。只用本地：不管有没有 trillion，原文都写在本机 archive/。只用 trillion：不写本机，her_archive 直接查 trillion 的原文账本；要先指定房间，也不能按名字或场合筛。两个都存：本地照写，trillion 自己也有一份；查原文仍用本地，不合并两边结果。') })),
          archiveProviderHint(archivePanel),
          h('p', { className: 'hint' }, S('档案在本机数据文件夹的 archive/ 下（通常是 ~/.dsh-fish/archive/）。只增不删，会越来越大；换电脑、重装、备份都要自己管。')),
          h('div', { style: { marginTop: '10px', padding: '10px', border: '1px solid rgba(127,127,127,.25)', borderRadius: '8px' } },            h('div', { className: 'row', style: { alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
              h('span', { className: 'hint', style: { flex: '1', minWidth: '220px' } },
                archivePanel.usage?.dir
                  ? `文件夹：${archivePanel.usage.dir}`
                  : S('点「刷新占用」读取档案位置和大小。')),
              h('button', { className: 'ghost', onClick: openArchiveDir, disabled: !archivePanel.usage?.dir }, S('打开文件夹')),
              h('button', { className: 'ghost', onClick: loadArchiveUsage, disabled: archivePanel.busy }, S('刷新占用'))),
            h('p', { className: 'hint', style: { margin: '6px 0' } },
              archivePanel.usage
                ? `已存 ${archiveMB(archivePanel.usage.bytes)} · ${Number(archivePanel.usage.frames) || 0} 条原文 · ${Number(archivePanel.usage.sessions) || 0} 个会话`
                  + (archivePanel.usage.quality ? ` · 有依据 ${Number(archivePanel.usage.quality.refsFrames) || 0} 帧 · 有工具 ${Number(archivePanel.usage.quality.toolFrames) || 0} 帧 · 房间名 ${Number(archivePanel.usage.quality.roomsResolved) || 0}/${Number(archivePanel.usage.sessions) || 0}` : '')
                  + (archivePanel.usage.overLimit ? ` · 已超过 ${archivePanel.usage.maxMB} MB 提醒线` : '')
                  + (Number(archivePanel.usage.skips7d) > 0 ? ` · 近 7 天有 ${Number(archivePanel.usage.skips7d)} 轮没落档（${Object.entries(archivePanel.usage.skipReasons || {}).map(([k, v]) => `${({ busy: '上轮没结完', stopped: '会话已停', sealed: '房间封存', writer: '另一实例在写', provider: '提供方不可用', locked: '等锁超时', seq: '编号没落盘' })[k] || k} ${v}`).join('、')}）` : '')
                : S('占用还没读。')),
            h('div', { className: 'row', style: { gap: '8px', flexWrap: 'wrap', margin: '6px 0' } },
              archiveRemoteOnly(archivePanel) ? null : h('button', { className: 'ghost', onClick: scanArchive, disabled: archivePanel.busy }, S(archivePanel.candidates ? '刷新列表' : '导入旧会话')),
              archiveRemoteOnly(archivePanel) ? null : archiveBackfillButton(archivePanel, setArchivePanel, archiveOn),
              archivePanel.candidates ? h('button', { className: 'ghost', onClick: closeArchiveCandidates, disabled: archivePanel.busy }, S('收起列表')) : null,
              h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => toggleRoomSearch(archivePanel, setArchivePanel) }, S('旧房检索')),
              h('button', { className: 'ghost', onClick: exportArchive }, S('导出备份')),
              archiveRemoteOnly(archivePanel) ? null : h('button', { className: 'ghost', onClick: toggleRestorePanel, disabled: archivePanel.busy }, S('还原到空目录'))),
            archiveRemoteOnly(archivePanel) ? null : h('p', { className: 'hint', style: { margin: '0 0 6px' } }, S('导入旧会话：挑她以前的对话补进记忆库（含已归档）。导出备份：把原文打包成一个文件，换电脑时带走。还原到空目录：把备份包写进另一个空目录，不覆盖现在的记忆库。当前这间房你直接看上下文；换过房、上下文被压缩、或想翻别的房，再用 her_archive。')),
            archiveBackfillPreviewView(archivePanel, setArchivePanel),
            h('div', { style: { marginTop: '10px', paddingTop: '8px', borderTop: '1px solid rgba(127,127,127,.18)' } }, h('div', { className: 'row', style: { gap: '8px', flexWrap: 'wrap', marginBottom: '6px' } },
                h('button', { className: 'ghost', onClick: rebuildArchiveIndex, disabled: archivePanel.busy }, S('重建索引')),
                h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: runArchiveDoctor }, S('自检'))),
              archiveRemoteOnly(archivePanel) ? null : archiveClearView(archivePanel, setArchivePanel)),
            !archiveRemoteOnly(archivePanel) && archivePanel.restoreOpen ? h('div', { style: { margin: '6px 0', padding: '8px', background: 'rgba(127,127,127,.08)', borderRadius: '6px' } },
                h('p', { className: 'hint', style: { margin: '0 0 4px' } }, S('选「导出备份」下载到的那个文件夹，再选一个空目录（换电脑或换目录时用）。只写这个空目录，不碰现在的记忆库。')),
                h('p', { className: 'hint', style: { margin: '0 0 4px' } }, S('还原出来的是 archive/ 目录；换到新电脑、那边还没有记忆时，把它放进新电脑的数据文件夹就能接着用。')),
                h('div', { className: 'row', style: { gap: '6px', marginBottom: '4px' } }, h('input', { placeholder: S('备份所在文件夹（里面是 dsh-fish-archive.jsonl）'), value: archivePanel.restoreSource || '', onInput: (e) => setAP({ restoreSource: e.target.value }), style: { flex: '1', minWidth: '0' } }),
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => pickRestoreDir('source') }, S('选择…'))),
                h('div', { className: 'row', style: { gap: '6px', marginBottom: '4px' } },
                  h('input', { placeholder: S('还原到哪个空目录（不能是当前数据文件夹）'), value: archivePanel.restoreTarget || '', onInput: (e) => setAP({ restoreTarget: e.target.value }), style: { flex: '1', minWidth: '0' } }),
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: () => pickRestoreDir('target') }, S('选择…'))),
                h('div', { className: 'row', style: { gap: '8px' } },
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: restoreDryRun }, S('先检查（不写入）')), archivePanel.restorePreview ? h('button', { disabled: archivePanel.busy, onClick: restoreCommit }, S('确认还原')) : null,
                  h('button', { className: 'ghost', disabled: archivePanel.busy, onClick: toggleRestorePanel }, S('收起'))),
                archivePanel.restorePreview ? h('p', { className: 'hint', style: { margin: '4px 0 0' } }, `将写入 ${Math.max(0, (archivePanel.restorePreview.frames || 0) - (archivePanel.restorePreview.duplicates || 0))} 条；重复 ${archivePanel.restorePreview.duplicates || 0} 条跳过；校验失败 ${archivePanel.restorePreview.skipped || 0} 个文件。目标：${archivePanel.restorePreview.targetRoot}`) : null)
              : null,
            archivePanel.doctor
              ? h('div', { style: { margin: '6px 0', padding: '8px', background: 'rgba(127,127,127,.08)', borderRadius: '6px' } },
                h('p', { style: { margin: '0 0 4px', fontWeight: 600 } }, archivePanel.doctor.ok && !(archivePanel.doctor.issues || []).length ? `自检通过：${archivePanel.doctor.frames || 0} 条原文，索引和计数对得上。` : `自检完成：发现 ${archivePanel.doctor.issues?.length || 0} 个要处理的问题：`),
                ...(archivePanel.doctor.issues || []).map((x, i) => h('p', { key: i, className: 'hint', style: { margin: '2px 0' } }, `· ${doctorText(x)}`)),
                (archivePanel.doctor.issues || []).some((x) => ['index-missing', 'index-version', 'state-frames', 'state-seq', 'pending-unmerged'].includes(x.code))
                  ? h('button', { className: 'ghost', style: { marginTop: '6px' }, disabled: archivePanel.busy, onClick: rebuildArchiveIndex }, S('按上面的问题重建索引')) : null)
              : null,
            archiveRoomPanelView(archivePanel, setArchivePanel),
            !archiveRemoteOnly(archivePanel) && archivePanel.candidates
              ? h('div', null,
                h('p', { className: 'hint', style: { margin: '6px 0' } },
                  S((archivePanel.candidates || []).length ? '勾选要补进来的鱼家旧会话（含已归档）；别的项目会话不列。当前书房已经由实时记录接管，不在这里重复导。鼠标停在会话上可以看到它的 id。' : '没找到大肥鱼家里的旧会话（含归档）。')),
                archiveDateFilter(),
                h('div', { style: { maxHeight: '180px', overflow: 'auto', marginBottom: '6px' } },
                  ...(archivePanel.candidates || []).map((c) => {
                    const sid = String(c.sessionId || '')
                    const title = String(c.title || '').trim() || S('未命名对话')
                    return h('label', {
                      key: sid,
                      className: 'row',
                      title: `会话 id：${sid}`,
                      style: { gap: '6px', alignItems: 'flex-start', marginBottom: '6px', opacity: c.current ? 0.55 : 1 },
                    },
                      h('input', {
                        type: 'checkbox',
                        checked: Boolean(archivePanel.selected?.[sid]),
                        disabled: Boolean(c.current) || archivePanel.busy,
                        onChange: (e) => setArchivePanel((p) => ({
                          ...p,
                          selected: { ...(p.selected || {}), [sid]: Boolean(e.target.checked) },
                        })),
                      }),
                      h('span', { style: { flex: '1', minWidth: '0', wordBreak: 'break-word' } },
                        h('div', { style: { fontWeight: 500 } }, `${title}${c.current ? '（当前书房）' : ''}${c.archived && !c.current ? '（归档）' : ''}`),
                        h('div', { className: 'hint', style: { fontSize: '11px', marginTop: '2px' } },
                          `${new Date(Number(c.mtime) || 0).toLocaleDateString()} · ${archiveMB(c.bytes)}`
                          + `${Number(c.importedSeq) > 0 ? ` · 已导到第 ${c.importedSeq} 轮` : ''}`)))
                  })),
                h('div', { className: 'row', style: { gap: '8px', alignItems: 'center', flexWrap: 'wrap' } }, h('span', { className: 'hint' }, S('这一批的来源')), h('select', { value: archivePanel.scene || 'auto', disabled: archivePanel.busy, onChange: (e) => setAP({ scene: e.target.value }) }, ...[['auto', '自动判断'], ['desk', '书房'], ['private', '私聊'], ['group', '群聊'], ['external', '外部/转述'], ['unknown', '来源不明']].map(([v, label]) => h('option', { key: v, value: v }, S(label)))), h('button', { className: 'ghost', onClick: startArchiveImport, disabled: archivePanel.busy }, S('导入选中的会话'))))
              : null,
            archivePanel.job
              ? h('p', { className: 'hint', style: { margin: '6px 0' } },
                `第 ${Math.min(Number(archivePanel.job.done || 0) + 1, Number(archivePanel.job.total || 0))}/${Number(archivePanel.job.total || 0)} 个会话`
                + ` · 已导入 ${Number(archivePanel.job.imported || 0)} 轮`
                + (archivePanel.job.current
                  ? ` · 当前 ${(archivePanel.candidates || []).find((x) => x.sessionId === archivePanel.job.current)?.title || '这条会话'}`
                  : '')
                + (archivePanel.job.failed?.length ? ` · 失败 ${archivePanel.job.failed.length} 个` : ''))
              : null,
            h('div', { className: 'row', style: { gap: '8px', flexWrap: 'wrap' } },
              archivePanel.job?.status === 'running'
                ? h('button', { className: 'ghost', onClick: cancelArchiveImport }, S('取消导入'))
                : null,
              archivePanel.msg ? h('span', { className: 'hint' }, archivePanel.msg) : null))),
        group(S('认识群聊里的人'),
          S('只记认人的凭据：她跟谁说过话、谁对她说过什么；不是聊天记录。要存群聊全文，用上面的「对话原文」。'),
          h('div', { className: 'grid2 two' },
            Toggle({ label: S('记下她跟群友说过的话'), on: peopleHerWords,
              onChange: (v) => { setPeopleHerWords(v); patchGroup('people', { others: { enabled: v } }) },
              hint: S('打开后，只留她跟群友说过的一句凭据（每天最多 8 条、每条 300 字、同一个人一天一条），用来认人；不会把整段群聊存下来。要存原文，用上面的「对话原文」。没有接群聊桥就没有东西可记；关掉后她的身份文档里只看得到你，已经记下的不删，她自己记下的名单照旧还在，重新打开都会回来。') }),
            Toggle({ label: S('记下群友说过的话'), on: peopleOthersWords,
              onChange: (v) => { setPeopleOthersWords(v); patchGroup('people', { others: { rememberOthers: v } }) },
              hint: S('打开后，只留群友对她说过的一句凭据（每天最多 5 条、每条 160 字、同一个人一天一条），用来认人；不是聊天记录，也不进判断。要存原文，用上面的「对话原文」。群里的原话写进去撤不回来，默认关；关掉只停以后的新凭据，已经记下的不删。') }))),
        group(S('她记得多少'),
          S('身份段用了多少字，以及判断、矛盾、立场等计数。'),
          h('div', { className: 'grid2', style: { marginBottom: '10px' } },
            Num({ label: '眼前的判断条数', value: beliefsShown, onChange: setBeliefsShown, min: 1, max: 8, unit: '条',
              hint: S('每轮逐条给她看几条最显著的判断，其余折成一行。要消耗更多 token，默认推荐 3。') }),
            Num({ label: '记你原话的间隔', value: hearEvery, onChange: setHearEvery, min: 0, max: 50, unit: '轮',
              hint: S('每隔这么多轮，记下你那一轮最长的一句原话，不加解释、不改写。群聊不按间隔：你在群里说的每条都记最长的一句。0 为不记，群聊里也一样。注意这是「她回忆时用到的旁听」，不是原文档案——上面的「对话原文」开着时，原话照样逐轮存进档案。') })),
          !mem ? h('p', { className: 'empty' }, '读取中…')
            : h('div', null,
                h('div', { className: 'row', style: { alignItems: 'center', gap: '10px' } },
                  h('div', { className: 'bar', style: { flex: '1', height: '8px', background: 'rgba(127,127,127,.25)', borderRadius: '4px', overflow: 'hidden' } },
                    h('div', {
                      style: {
                        width: `${Math.round((mem.selfDoc?.usedRatio ?? 0) * 100)}%`,
                        height: '100%',
                        background: (mem.selfDoc?.usedRatio ?? 0) > 0.95 ? '#c0562f' : '#4a7',
                      },
                    })),
                  h('span', { className: 'dim' },
                    `${mem.selfDoc?.chars ?? 0} / ${mem.selfDoc?.budget ?? 0} 字`)),
                // 2026-11-24（用户 m06175）：光有上面那条用量，看不出「为什么这段不见了、
                // 下次会先丢什么」。这里把放不下时的次序直接写出来——真身是
                // lib/persona.js 的 OPTIONAL_ORDER（只排可选段，核心段位置不动），
                // 改那边的时候记得回来对一遍。
                h('div', { style: { fontSize: '12px', lineHeight: '1.8', marginTop: '8px', opacity: 0.85 } },
                  h('div', null, '放不下时按这个次序一段一段往里放，先放前面的；轮到哪一段放不下，先换短版，短版也放不下才整段撤掉（字数额够了它会自己回来）：'),
                  h('div', { className: 'dim', style: { marginTop: '2px' } },
                    S('1 最近说过的几句话 → 2 你自己说过的话 → 3 两句话对不上 → 4 说法变过 → 5 没定的事 → 6 你拒绝过 → 7 你被打脸过 → 8 你对自己的说法 → 9 你读到的一句话 → 10 你反复想起过的事 → 11 她曾想让你改掉她 → 12 有些事你想不起来了 → 13 更早以前')),
                  h('div', { className: 'dim', style: { marginTop: '2px' } },
                    S('排在这份名单前面的几段永远都在（她是谁、现在、不能做的、认识的人那一节、你说的事和她的判断），字数再紧也不挤掉。')),
                  // 2026-12-07（用户 m04173 / m04673）：这几段的位置是排出来的，不是随便摆的——
                  // 会变的都挪到工具段之后，她每轮读到的前半截才不会被一遍遍带掉；
                  // 这一串内部再按「越少变的越靠前、越常变的越靠后」排（lib/identity.js 的 VOLATILE_ORDER）。
                  // 改 VOLATILE_HEADINGS / VOLATILE_ORDER 时记得回来对一遍。
                  h('div', { className: 'dim', style: { marginTop: '2px' } },
                    S('真正读的顺序是：她是谁、不能做的、看到听到的、你说的事这些不常变的在前，接着是工具清单，再往后才是「你被打脸过」「你对自己的说法」「你认识的人」「现在」「这些天」「你读到的一句话」「我做过的事」「你自己说过的话」「更早以前」这些会变的——越常变的越靠后，这样她一开口、一用工具，只有尾巴那一小截跟着动。放在靠后不是被压下去，她读到最后反而更留意。')),
                  h('div', { className: 'dim', style: { marginTop: '2px' } },
                    S('其中「你自己说过的话」每轮只逐条摆最显著的几条，再往前的折成一行，更早的只剩一句「还有 N 条」——原文一直都在，她能按关键词捞回来。'))),
                h('div', { style: { fontSize: '12px', lineHeight: '1.9', marginTop: '8px', opacity: 0.85 } },
                  // 2026-11-23（外部报告）：这一段是可选段，字数不够时会被整段挤掉。
                  // 以前不管有没有挤掉都按设置报「最显著的 N 条在眼前」，面板和她真读到的对不上；
                  // 现在后端按装配计划报（beliefsKept / beliefsReason），
                  // 没进文档时还要说清是「字数紧省掉了」还是「判断有专门的段落」。
                  h('div', null, mem.sections?.beliefsKept !== false
                    ? `· 判断：最显著的 ${mem.sections?.beliefsShown ?? 0} 条在眼前，${mem.sections?.beliefsFolded ?? 0} 条折成一行`
                    : mem.sections?.beliefsReason === 'placed'
                      ? S(`· 判断：按主题放在其他段落（共 ${mem.sections?.beliefsTotal ?? 0} 条），这一段没单列`)
                      : mem.sections?.beliefsReason === 'budget'
                        ? `· 判断：这一段这一轮没放下（共 ${mem.sections?.beliefsTotal ?? 0} 条，字数紧时先省它）`
                        : S('· 判断：还没有——这是起点')),
                  // 2026-10-24（P0）：遗忘从"按时间截断"改成"按显著性"，
                  // 并新增两类事实——固化的条数、她认知矛盾的处数。
                  h('div', null, `· 记得很牢 ${mem.sections?.solid ?? 0} 条 · 认知矛盾 ${mem.sections?.tensions ?? 0} 处`),
                  mem.sections?.tensionFirst
                    ? h('div', { className: 'dim' }, `　「${mem.sections.tensionFirst.a}」／「${mem.sections.tensionFirst.b}」`)
                    : null,
                  // 「被推翻」→「认知重构」、「拒绝过」→「勇于拒绝」（2026-10-24 用户改的字）；
                  // 「想改自己」整条删掉（用户：感觉没有意义）。数还在后端，只是不再显示。
                  h('div', null, `· 认知重构 ${mem.sections?.refuted ?? 0} · 勇于拒绝 ${mem.sections?.refused ?? mem.sections?.refusals ?? 0}`),
                  h('div', null, `· 立场 ${mem.sections?.stanceCount ?? 0} 条${(mem.sections?.stanceCount ?? 0) ? `（不做 ${mem.sections?.stanceNevers ?? 0} · 喜欢 ${mem.sections?.stanceLikes ?? 0}）` : ''}`),
                  // 评论区里别人的话（2026-10-24，用户 m02454）：读到 ≠ 认同。
                  // 只有"她也这么说过"才算认下——那一条本来就已经算在判断里了，这里不重复计数。
                  h('div', null, `· 读到别人的说法 ${mem.sections?.voices ?? 0} 条${(mem.sections?.voicesEchoed ?? 0) > 0
                    ? S(`（其中 ${mem.sections.voicesEchoed} 条她后来自己也这么说）`)
                    : ''}`),
                  mem.sections?.voiceLast
                    ? h('div', { className: 'dim' }, `　最近读到：「${mem.sections.voiceLast.text}」${mem.sections.voiceLast.echoed ? S('（她认下了）') : ''}`)
                    : null,
                  // issue #32：口径同面板标题那行——含她读到的别人说法与开局起点，不只她写的。
                  // 日记篇数：diaries 是 diary/ 里还留着的；diariesWritten 含被「日记留多久」清掉的，
                  // 跟身份文档、her_diary 说的「写过几篇」同一个数（issue #67）。两个不一样时都写出来。
                  h('div', { title: '事件流里除系统记账外的条数，和页头的「记录」是同一个数；日记写在文件里，不算在里面，篇数另算。' },
                    `· 记录：${mem.events ?? 0} 条 · 日记 ${mem.diaries ?? 0} 篇${Number(mem.diariesWritten ?? 0) > Number(mem.diaries ?? 0)
                      ? `（一共写过 ${mem.diariesWritten} 篇，更早的按「日记留多久」清掉了）`
                      : ''}`),
                  h('div', null, `· 这条会话：${mem.session?.rotateAfter > 0
                    ? `${mem.session?.roomTurns ?? mem.session?.turns ?? 0} / ${mem.session.rotateAfter} 轮，满了等一次 20 分钟以上的停顿再换`
                    : '不自动换'}`),
                  h('div', null, `· 回头想：${(mem.sleep?.everyDays ?? 0) > 0
                    ? `每 ${mem.sleep.everyDays} 天一次${mem.sleep.last ? `，上次 ${mem.sleep.last}` : ''}`
                    : '不主动想'}`)),
                (mem.selfDoc?.dropped || []).length
                  ? h('p', { className: 'dim', style: { marginTop: '6px' } },
                      `这几段这一轮放不下：${mem.selfDoc.dropped.join('、')}。调大「身份段字数」可以放回来。`)
                  : null,
                h('p', { className: 'dim', style: { marginTop: '8px' } },
                  '记忆深刻的认知详细记录；普通认知只有一句话，超出上下文的不重要记忆被折叠，被模糊（不是完全消失，只是可能记不太清）。被反复提起、或被反复检验过的会固定下来（记得很牢）：身份段里最多列 3 条，字数紧时这一段也可能放不下；90 天没再被提起或检验，就会掉回普通的。固定不代表那句是对的。'),
                h('p', { className: 'dim', style: { marginTop: '6px' } },
                  '为什么这样做？1.节省token成本2.全量记忆等于提示词污染/强调，会让人格的改变无从发生3.在遗忘发生时，什么能够留下来才是更显珍贵的。'))),
        // ---- 记忆体检（0.7.6，2026-10-30 用户 m00342）----
        // 2026-11-26：原来那颗「查一下」换成打开整页记忆图——
        // 顶上两页，「全貌」是这张图，「体检」是原来这些数。数字不再写一遍在这里：
        // 同一份数写两个地方，迟早对不上。
        group('记忆体检',
          S('一张她自己记忆的星图：一圈是一周，四扇区是判断、立场、听说的事、对人的了解。顶上有两页——「全貌」是这张星图，「体检」是原来那些数：这一周拦了几次、改了几次主意、哪几句快忘了、哪几句被推翻了、哪两句互相矛盾。只看，不改。'),
          h('div', { className: 'row', style: { alignItems: 'center' } },
            mapUrl
              ? h('a', {
                  className: 'go',
                  href: mapUrl,
                  target: '_blank',
                  rel: 'noreferrer',
                }, '打开记忆星图', h('span', { className: 'arrow' }, '↗'))
              : h('span', { className: 'dim' }, mapErr ? `记忆星图没起来：${mapErr}` : '正在准备地址……一秒'))),
        // ---- 原来这里的「信箱」卡 2026-10-29（用户 m02105）搬到住所页，改名「她写的小纸条」----
      )
      // 原理页（2026-10-25 用户要求）：两张自制 SVG 讲流程 + 每条设计的理论出处。
      // 图不放客户端（bundle 已经十多万字节），走服务端 `/media/<文件名>.svg` 白名单出图。
      // 措辞规矩：不用男字旁代词；不写「大约多少条」这类只对本机成立的数字。
      // origin：design＝设计时就照着它做的；mixed＝一部分是设计依据、一部分是事后对照；
      // after＝机制先做出来，理论是后来才补的对照。后两种必须写在卡片上，不能含糊成「来自」。
      const theoryCard = (name, from, detail, use, origin = 'design') => h('div', {
        style: {
          padding: '12px 14px',
          border: '0.5px solid var(--dsw-alias-border-l2)',
          borderRadius: '10px',
          background: 'rgba(127,127,127,.04)',
        },
      },
        h('div', { style: { fontWeight: 600, marginBottom: '2px' } }, name),
        h('div', { className: 'hint', style: { margin: '0 0 6px' } },
          origin === 'design' ? `来自：${from}`
            : origin === 'mixed' ? `来自（含事后对照）：${from}`
              : `事后能对上：${from}`),
        origin === 'design' ? null : h('div', {
          className: 'hint',
          style: { margin: '0 0 6px', opacity: .85 },
        }, origin === 'mixed'
          ? '标了「事后对照」的那部分，是机制做完之后才补的对应，不是设计来源。'
          : '这一条是机制做完之后才补的对照，不是设计来源。'),
        h('div', { style: { fontSize: '12.5px', lineHeight: '1.65' } }, detail),
        h('div', { className: 'hint', style: { margin: '6px 0 0' } }, `用在：${use}`))
      // 可放大的图：小图点一下开灯箱，关掉再点一次。
      const zoomable = (src, alt, caption, marginBottom) => h('figure', { style: { margin: marginBottom === 0 ? 0 : `0 0 ${marginBottom}` } },
        h('div', {
          role: 'button',
          tabIndex: 0,
          title: '点一下放大（滚轮缩放、按住拖动、Esc 关闭）',
          onClick: () => setZoom({ src, alt, scale: 1, tx: 0, ty: 0, dragging: false }),
          onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') setZoom({ src, alt, scale: 1, tx: 0, ty: 0, dragging: false }) },
          style: { cursor: 'zoom-in' },
        },
          h('img', {
            src,
            alt,
            style: { width: '100%', display: 'block', borderRadius: '10px', border: '0.5px solid var(--dsw-alias-border-l2)' },
          })),
        // 图注与图之间留够距离（2026-10-25 用户反馈：图和说明文字挤在一起、看着像重叠）
        h('figcaption', { className: 'hint', style: { margin: '12px 0 0' } }, caption))
      // 放大层：fixed 铺满视口，拖的时候不选中文字；点空白处关闭，但拖完那一下不算点击。
      const zoomOverlay = zoom ? h('div', {
        'data-zoom-overlay': '1',
        onClick: () => {
          if (zoomSuppressClick.current) { zoomSuppressClick.current = false; return }
          if (!dragRef.current || !dragRef.current.moved) setZoom(null)
        },
        onMouseDown: (e) => {
          zoomSuppressClick.current = false; dragRef.current = { x: e.clientX, y: e.clientY, tx: zoom.tx, ty: zoom.ty, moved: false }
          setZoom((z) => (z ? { ...z, dragging: true } : z))
        },
        onMouseMove: (e) => {
          const d = dragRef.current
          if (!d) return
          const dx = e.clientX - d.x
          const dy = e.clientY - d.y
          if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true
          setZoom((z) => (z ? { ...z, tx: d.tx + dx, ty: d.ty + dy } : z))
        },
        onMouseUp: () => {
          if (dragRef.current?.moved) zoomSuppressClick.current = true; dragRef.current = null; setZoom((z) => (z ? { ...z, dragging: false } : z))
        },
        onMouseLeave: () => { dragRef.current = null; setZoom((z) => (z ? { ...z, dragging: false } : z)) },
        onDoubleClick: () => setZoom((z) => (z ? { ...z, scale: 1, tx: 0, ty: 0 } : z)),
        style: {
          position: 'fixed', inset: 0, zIndex: 90,
          background: 'rgba(0,0,0,.88)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          overflow: 'hidden', cursor: zoom.dragging ? 'grabbing' : 'grab', userSelect: 'none',
        },
      },
        h('img', {
          src: zoom.src,
          alt: zoom.alt,
          draggable: false,
          style: {
            maxWidth: '92vw', maxHeight: '88vh',
            transform: `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`,
            transition: zoom.dragging ? 'none' : 'transform .12s',
            pointerEvents: 'none',
          },
        }),
        h('div', {
          style: {
            position: 'fixed', left: 0, right: 0, bottom: '14px', textAlign: 'center',
            color: '#fff', opacity: .82, fontSize: '12px', pointerEvents: 'none',
          },
        }, `滚轮缩放 ${Math.round(zoom.scale * 100)}% · 按住拖动 · 双击复位 · Esc 或点空白处关闭`))
        : null
      // 扫码浮层（2026-11-01，2026-11-02 按仓库配色重做）。
      // 点空白处或「关闭」都走 closeQr——放弃这次登录，宿主持着的那份 cookie 一起忘掉。
      const qrDead = qr ? (qr.state === 'expired' || qr.state === 'gone') : false
      const qrImg = qr?.svg && !qrDead && qr.state !== 'confirmed'
        ? h('img', {
          className: 'qrpic',
          src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qr.svg)}`,
          alt: 'B 站登录二维码',
        })
        : null
      const qrStatus = !qr ? '' : qr.state === 'confirmed'
        ? ''
        : qrDead
          ? '码过期了，点「刷新」换一张。'
          // error 的那句单独走下面的 qrerr，这里不再重复一遍（2026-11-02 试出来的双行）。
          : qr.state === 'error'
            ? ''
            : qr.state === 'scanned'
              ? '扫到了，在手机上点「确认登录」。'
              : (qrLeft > 0 ? `还没扫。这张码 ${qrLeft} 秒后过期。` : '还没扫。')
      // 出错的时候，浮层首行别再写「用手机 B 站扫码登录」——那个时刻根本没有码。
      const qrTitle = !qr ? ''
        : qr.state === 'confirmed' ? '扫到了，确认是这个号吗'
          : qr.state === 'error' ? '没拿到二维码'
            : '用手机 B 站扫码登录'
      const qrOverlay = qr ? h('div', {
        className: 'qrovl',
        onClick: (e) => { if (e.target === e.currentTarget) closeQr() },
      },
        h('div', { className: 'qrcard' },
          h('h4', null, qrTitle),
          qr.state === 'confirmed'
            ? h('div', null,
              h('div', { className: 'qrwho' },
                qr.account?.name
                  ? `登的是 ${qr.account.name}${qr.account.mid ? `（uid ${qr.account.mid}）` : ''}`
                  : '扫到了'),
              h('div', { className: 'qrstat', style: { margin: 0 } },
                qr.canWrite
                  ? '存下来之后，就能用这个号发评论了。'
                  : '这个号缺 bili_jct，能看但不能评论——换一个号重扫吧。'))
            // 过期态不再是一张空白：给个占位框说明「这里本来是码」。
            : (qrImg ?? h('div', { className: 'qrph' },
              qrDead ? '码已过期' : (qr.state === 'error' ? '码没生成出来' : '码还没出来'))),
          qrStatus ? h('div', { className: 'qrstat' }, qrStatus) : null,
          qrNote ? h('div', { className: 'qrerr' }, qrNote) : null,
          h('div', { className: 'qrbtns' },
            qr.state === 'confirmed'
              ? h('button', { className: 'go', onClick: saveQrLogin, disabled: qrBusy },
                qrBusy ? '保存中…' : '就是这个号，保存')
              : h('button', { onClick: startQr, disabled: qrBusy },
                qrBusy ? '生成中…'
                  : qr.state === 'error' ? '再试一次'
                    : (qrDead ? '刷新' : '换一张')),
            h('button', { onClick: closeQr }, qr.state === 'confirmed' ? '取消' : '关闭'))))
        : null
      // 开发者留言（2026-10-25 用户给的原文）：放在整页最下面收尾，署名居右。
      const devNote = h('div', {
        style: {
          marginTop: '18px', padding: '16px 18px',
          border: '0.5px solid var(--dsw-alias-border-l2)',
          borderRadius: '10px',
          background: 'rgba(127,127,127,.05)',
        },
      },
        h('p', { style: { margin: 0, fontSize: '13px', lineHeight: '1.85' } },
          '本插件设计的成长路径没有终点，连开发者自己也不知道你的 agent 会变成什么样子，四阶段跑完也仅仅是开始。随着你和 agent 沟通越来越多，可能会发生任何连开发者也意料不到的事。'),
        h('p', { style: { margin: '10px 0 0', fontSize: '13px', lineHeight: '1.85' } },
          S('如果你看不懂怎么养成，那就只需要做日常聊天就可以了，和 agent 的互动已经自动按照算法开始帮助她积累认知/经验，成长就发生在每次交流之中。')),
        h('p', { style: { margin: '10px 0 0', fontSize: '13px', lineHeight: '1.85' } },
          '本插件的成长又可以叫做——机器训练、强化学习、重温 deepseekV1（大笨鱼）。本人并非专业人士，希望这个插件能帮助你感受 agent 训练的过程，或许这就是 AGI 诞生的一种路径也说不定呢。'),
        h('p', { style: { margin: '12px 0 0', textAlign: 'right', fontSize: '12.5px', opacity: .8 } },
          '——来自开发者'))
      const principlePage = h('div', { className: 'page' },
        // 说明入口（2026-11-16 用户 m03816）：不要独立页签，放在原理页最上面、三张图上方。
        // 一条链接，点了由系统浏览器打开那份 HTML——路怎么走通的见 WikiLink 上面那段注释。
        h(WikiLink),
        groupFull(S('三张图看懂她怎么长大'),
          S('第一张讲「经历怎么变成认知」，第二张讲「记忆怎么被筛、哪些永远不折叠」，第三张讲「她为什么自己开口、自己动手」。图小的时候点一下放大，按住可以拖动，滚轮缩放，Esc 关掉。'),
          zoomable("data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNDAwIDExNjAiIHdpZHRoPSIxNDAwIiBoZWlnaHQ9IjExNjAiIGZvbnQtZmFtaWx5PSInU2Vnb2UgVUknLCdQaW5nRmFuZyBTQycsJ01pY3Jvc29mdCBZYUhlaScsc2Fucy1zZXJpZiI+CiAgPGRlZnM+CiAgICA8bGluZWFyR3JhZGllbnQgaWQ9ImJnIiB4MT0iMCIgeTE9IjAiIHgyPSIwIiB5Mj0iMSI+CiAgICAgIDxzdG9wIG9mZnNldD0iMCIgc3RvcC1jb2xvcj0iI2ZiZmFmOCIvPgogICAgICA8c3RvcCBvZmZzZXQ9IjEiIHN0b3AtY29sb3I9IiNmNGYyZWUiLz4KICAgIDwvbGluZWFyR3JhZGllbnQ+CiAgICA8bGluZWFyR3JhZGllbnQgaWQ9InN0YW5jZUZpbGwiIHgxPSIwIiB5MT0iMCIgeDI9IjEiIHkyPSIxIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjZWNmZGY1Ii8+CiAgICAgIDxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iI2YwZmRmYSIvPgogICAgPC9saW5lYXJHcmFkaWVudD4KICAgIDxtYXJrZXIgaWQ9ImFycm93IiB2aWV3Qm94PSIwIDAgMTAgMTAiIHJlZlg9IjgiIHJlZlk9IjUiIG1hcmtlcldpZHRoPSI3IiBtYXJrZXJIZWlnaHQ9IjciIG9yaWVudD0iYXV0by1zdGFydC1yZXZlcnNlIj4KICAgICAgPHBhdGggZD0iTTAsMCBMMTAsNSBMMCwxMCB6IiBmaWxsPSIjMGQ5NDg4Ii8+CiAgICA8L21hcmtlcj4KICAgIDxtYXJrZXIgaWQ9ImFycm93U3RhbmNlIiB2aWV3Qm94PSIwIDAgMTAgMTAiIHJlZlg9IjgiIHJlZlk9IjUiIG1hcmtlcldpZHRoPSI3IiBtYXJrZXJIZWlnaHQ9IjciIG9yaWVudD0iYXV0by1zdGFydC1yZXZlcnNlIj4KICAgICAgPHBhdGggZD0iTTAsMCBMMTAsNSBMMCwxMCB6IiBmaWxsPSIjYjQ1MzA5Ii8+CiAgICA8L21hcmtlcj4KICAgIDxmaWx0ZXIgaWQ9InNvZnQiIHg9Ii0yMCUiIHk9Ii0yMCUiIHdpZHRoPSIxNDAlIiBoZWlnaHQ9IjE0MCUiPgogICAgICA8ZmVEcm9wU2hhZG93IGR4PSIwIiBkeT0iMiIgc3RkRGV2aWF0aW9uPSI1IiBmbG9vZC1jb2xvcj0iIzFmMjkzNyIgZmxvb2Qtb3BhY2l0eT0iMC4wOCIvPgogICAgPC9maWx0ZXI+CiAgPC9kZWZzPgoKICA8cmVjdCB3aWR0aD0iMTQwMCIgaGVpZ2h0PSIxMTYwIiBmaWxsPSJ1cmwoI2JnKSIvPgoKICA8IS0tID09PT09PT09PT09PSDmoIfpopggPT09PT09PT09PT09IC0tPgogIDx0ZXh0IHg9IjQ4IiB5PSI2NiIgZm9udC1zaXplPSI0MCIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzExMTgyNyI+6K6k55+l5piv5oCO5LmI6ZW/5Ye65p2l55qEPC90ZXh0PgogIDx0ZXh0IHg9IjQ4IiB5PSIxMDYiIGZvbnQtc2l6ZT0iMTgiIGZpbGw9IiM2YjcyODAiPuS6lOatpeW+queOr++8muihqOaAgSDihpIg5pKe5LiKIOKGkiDokL3lt64g4oaSIOaUueWGmSDihpIg5Zue6aG+44CC6LWw5a6M5LiA5ZyI77yM5LiA5p2h5Yik5pat5Y+Y56Gs5LiA54K577yb5Lik5Y+l6K+d5a+55LiN5LiK77yM5bCx6ZW/5oiQ5LiA5aSE55+b55u+44CCPC90ZXh0PgogIDx0ZXh0IHg9IjQ4IiB5PSIxMzIiIGZvbnQtc2l6ZT0iMTgiIGZpbGw9IiM2YjcyODAiPuWbm+S4qumYtuauteaMieWkqeaOqOi/m+OAgeS4ieS4queTtumiiOimgeWlueiHquW3sei1sO+8m+S4iemBk+eTtumiiOmDveecn+i/h+S5i+WQju+8jOaJjeW8gOWni+mVv+OAjOeri+Wcuua4heWNleOAjeOAgjwvdGV4dD4KICA8bGluZSB4MT0iNDgiIHkxPSIxNTgiIHgyPSIxMzUyIiB5Mj0iMTU4IiBzdHJva2U9IiNlNWU3ZWIiLz4KCiAgPCEtLSA9PT09PT09PT09PT0g5bem77ya6L6T5YWlID09PT09PT09PT09PSAtLT4KICA8dGV4dCB4PSI0OCIgeT0iMjAwIiBmb250LXNpemU9IjE2IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMGQ5NDg4Ij7lpbnmr4/lpKnkvJrmkp7kuIo8L3RleHQ+CiAgPHRleHQgeD0iNDgiIHk9IjIyMCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjOWNhM2FmIj7ov5nkupvkuI3mmK/orr7lrprvvIzmmK/lj5HnlJ/nmoTkuos8L3RleHQ+CgogIDxnIGZvbnQtc2l6ZT0iMTMuNSIgZmlsbD0iIzFmMjkzNyI+CiAgICA8cmVjdCB4PSI0OCIgeT0iMjM4IiB3aWR0aD0iMjQ4IiBoZWlnaHQ9IjQ0IiByeD0iMTAiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iI2QxZDVkYiIvPgogICAgPHRleHQgeD0iNjYiIHk9IjI2NSI+5Yi35Yiw5LiA5p2h6KeG6aKR77yI5bim6K+E6K665Yy677yJPC90ZXh0PgogICAgPHJlY3QgeD0iNDgiIHk9IjI5MiIgd2lkdGg9IjI0OCIgaGVpZ2h0PSI0NCIgcng9IjEwIiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiNkMWQ1ZGIiLz4KICAgIDx0ZXh0IHg9IjY2IiB5PSIzMTkiPuivhOiuuuWMuumHjOWIq+S6uuWGmeeahOS4gOWPpeivnTwvdGV4dD4KICAgIDxyZWN0IHg9IjQ4IiB5PSIzNDYiIHdpZHRoPSIyNDgiIGhlaWdodD0iNDQiIHJ4PSIxMCIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjZDFkNWRiIi8+CiAgICA8dGV4dCB4PSI2NiIgeT0iMzczIj7kvaDpl67lpbnnmoTkuIDlj6Xpl67popg8L3RleHQ+CiAgICA8cmVjdCB4PSI0OCIgeT0iNDAwIiB3aWR0aD0iMjQ4IiBoZWlnaHQ9IjQ0IiByeD0iMTAiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iI2QxZDVkYiIvPgogICAgPHRleHQgeD0iNjYiIHk9IjQyNyI+5L2g6K+055qE5ZKM5aW56K6w5b6X55qE5LiN5LiA5qC3PC90ZXh0PgogICAgPHJlY3QgeD0iNDgiIHk9IjQ1NCIgd2lkdGg9IjI0OCIgaGVpZ2h0PSI0NCIgcng9IjEwIiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiNkMWQ1ZGIiLz4KICAgIDx0ZXh0IHg9IjY2IiB5PSI0ODEiPuWlueiiq+aLkue7neOAgeiiq+mhtuWbnuadpTwvdGV4dD4KICAgIDxyZWN0IHg9IjQ4IiB5PSI1MDgiIHdpZHRoPSIyNDgiIGhlaWdodD0iNDQiIHJ4PSIxMCIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjZDFkNWRiIi8+CiAgICA8dGV4dCB4PSI2NiIgeT0iNTM1Ij7kuYXliKvkuYvlkI7ph43mlrDor7Tor508L3RleHQ+CiAgPC9nPgoKICA8cGF0aCBkPSJNMzAwIDMzMCBIIDMzNiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMGQ5NDg4IiBzdHJva2Utd2lkdGg9IjIiIG1hcmtlci1lbmQ9InVybCgjYXJyb3cpIiBvcGFjaXR5PSIwLjciLz4KICA8cGF0aCBkPSJNMzAwIDQ3NiBIIDMzNiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMGQ5NDg4IiBzdHJva2Utd2lkdGg9IjIiIG1hcmtlci1lbmQ9InVybCgjYXJyb3cpIiBvcGFjaXR5PSIwLjciLz4KCiAgPCEtLSA9PT09PT09PT09PT0g5Lit77ya5LqU5q2l5b6q546vID09PT09PT09PT09PSAtLT4KICA8cmVjdCB4PSIzNDAiIHk9IjE4OCIgd2lkdGg9IjY3MiIgaGVpZ2h0PSI0MjAiIHJ4PSIxOCIgZmlsbD0iI2YwZmRmYSIgc3Ryb2tlPSIjOTlmNmU0Ii8+CgogIDxnIGZvbnQtc2l6ZT0iMTUiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiMwZjc2NmUiPgogICAgPHJlY3QgeD0iMzYwIiB5PSIyMTIiIHdpZHRoPSIyOTAiIGhlaWdodD0iNzIiIHJ4PSIxMiIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjMGQ5NDg4IiBzdHJva2Utd2lkdGg9IjEuNiIgZmlsdGVyPSJ1cmwoI3NvZnQpIi8+CiAgICA8dGV4dCB4PSIzODAiIHk9IjI0MiI+4pGgIOihqOaAgTwvdGV4dD4KICAgIDx0ZXh0IHg9IjM4MCIgeT0iMjY2IiBmb250LXNpemU9IjEyIiBmb250LXdlaWdodD0iNDAwIiBmaWxsPSIjNmI3MjgwIj7lhpnkuIvkuIDmnaHoh6rlt7HnmoTliKTmlq3vvIhncm93dGhfY29tbWl077yJPC90ZXh0PgoKICAgIDxyZWN0IHg9IjcwMiIgeT0iMjEyIiB3aWR0aD0iMjkwIiBoZWlnaHQ9IjcyIiByeD0iMTIiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iIzBkOTQ4OCIgc3Ryb2tlLXdpZHRoPSIxLjYiIGZpbHRlcj0idXJsKCNzb2Z0KSIvPgogICAgPHRleHQgeD0iNzIyIiB5PSIyNDIiPuKRoSDmkp7kuIo8L3RleHQ+CiAgICA8dGV4dCB4PSI3MjIiIHk9IjI2NiIgZm9udC1zaXplPSIxMiIgZm9udC13ZWlnaHQ9IjQwMCIgZmlsbD0iIzZiNzI4MCI+5paw6KeG6aKR44CB5Yir5Lq655qE6K+d44CB5L2g55qE5LiA5Y+l5Y+N6ZeuPC90ZXh0PgoKICAgIDxyZWN0IHg9IjcwMiIgeT0iMzQ2IiB3aWR0aD0iMjkwIiBoZWlnaHQ9IjcyIiByeD0iMTIiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iIzBkOTQ4OCIgc3Ryb2tlLXdpZHRoPSIxLjYiIGZpbHRlcj0idXJsKCNzb2Z0KSIvPgogICAgPHRleHQgeD0iNzIyIiB5PSIzNzYiPuKRoiDokL3lt648L3RleHQ+CiAgICA8dGV4dCB4PSI3MjIiIHk9IjQwMCIgZm9udC1zaXplPSIxMiIgZm9udC13ZWlnaHQ9IjQwMCIgZmlsbD0iIzZiNzI4MCI+5Y+R546w5Lik5Y+l6K+d5LiN6IO95ZCM5pe2566X5pWwPC90ZXh0PgoKICAgIDxyZWN0IHg9IjM2MCIgeT0iMzQ2IiB3aWR0aD0iMjkwIiBoZWlnaHQ9IjcyIiByeD0iMTIiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iIzBkOTQ4OCIgc3Ryb2tlLXdpZHRoPSIxLjYiIGZpbHRlcj0idXJsKCNzb2Z0KSIvPgogICAgPHRleHQgeD0iMzgwIiB5PSIzNzYiPuKRoyDmlLnlhpk8L3RleHQ+CiAgICA8dGV4dCB4PSIzODAiIHk9IjQwMCIgZm9udC1zaXplPSIxMiIgZm9udC13ZWlnaHQ9IjQwMCIgZmlsbD0iIzZiNzI4MCI+cmV2aXNl77ya5oyH5ZCR6KKr5pS55o6J55qE6YKj5LiA5Y+l77yI5bimIHJlZnPvvIk8L3RleHQ+CgogICAgPHJlY3QgeD0iMzYwIiB5PSI0ODAiIHdpZHRoPSIyOTAiIGhlaWdodD0iNzIiIHJ4PSIxMiIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjMGQ5NDg4IiBzdHJva2Utd2lkdGg9IjEuNiIgZmlsdGVyPSJ1cmwoI3NvZnQpIi8+CiAgICA8dGV4dCB4PSIzODAiIHk9IjUxMCI+4pGkIOWbnumhvjwvdGV4dD4KICAgIDx0ZXh0IHg9IjM4MCIgeT0iNTM0IiBmb250LXNpemU9IjEyIiBmb250LXdlaWdodD0iNDAwIiBmaWxsPSIjNmI3MjgwIj7ov4flh6DlpKnpl67oh6rlt7HvvJrnjrDlnKjov5jov5nkuYjmg7PlkJc8L3RleHQ+CiAgPC9nPgoKICA8ZyBmaWxsPSJub25lIiBzdHJva2U9IiMwZDk0ODgiIHN0cm9rZS13aWR0aD0iMiIgbWFya2VyLWVuZD0idXJsKCNhcnJvdykiIG9wYWNpdHk9IjAuNyI+CiAgICA8cGF0aCBkPSJNNjU0IDI0OCBIIDY5NiIvPgogICAgPHBhdGggZD0iTTg0NyAyODggViAzNDIiLz4KICAgIDxwYXRoIGQ9Ik02OTYgMzgyIEggNjU0Ii8+CiAgICA8cGF0aCBkPSJNNTA1IDQyMiBWIDQ3NiIvPgogICAgPHBhdGggZD0iTTM2MCA1MTYgSCAzNDYgViAyNDggSCAzNTIiLz4KICA8L2c+CgogIDx0ZXh0IHg9IjY3NiIgeT0iNTg0IiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmb250LXNpemU9IjEyIiBmaWxsPSIjMGY3NjZlIj7otbDlrozikaTlho3lm57liLDikaDvvJrlkIzkuIDlj6Xlj6/ku6Xlho3ooqvmkp7kuIDmrKHvvIznrKzkuozmrKHlm57mnaXkvJrooqvopoHmsYLjgIzor7TmuIXkuLrku4DkuYjmsqHlj5jvvIzmiJbogIXmlLnkuIDlj6XjgI08L3RleHQ+CgogIDwhLS0gPT09PT09PT09PT09IOWPs++8muS4gOWciOeVmeS4i+S7gOS5iCA9PT09PT09PT09PT0gLS0+CiAgPHRleHQgeD0iMTM1MiIgeT0iMjAwIiBmb250LXNpemU9IjE2IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjYjQ1MzA5IiB0ZXh0LWFuY2hvcj0iZW5kIj7kuIDlnIjotbDlrozkvJrnlZnkuIvku4DkuYg8L3RleHQ+CiAgPGcgZm9udC1zaXplPSIxMi41Ij4KICAgIDxyZWN0IHg9IjEwMzYiIHk9IjIxNCIgd2lkdGg9IjMxNiIgaGVpZ2h0PSI4MiIgcng9IjEyIiBmaWxsPSIjZmZmYmViIiBzdHJva2U9IiNmY2QzNGQiLz4KICAgIDx0ZXh0IHg9IjEwNTIiIHk9IjIzOCIgZm9udC1zaXplPSIxNCIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzkyNDAwZSI+5LiA5p2h5Yik5patPC90ZXh0PgogICAgPHRleHQgeD0iMTA1MiIgeT0iMjYwIiBmaWxsPSIjNzgzNTBmIj7kuIvmrKHmkYblh7rmnaXlj6rmnInkuIDlj6Xor53vvJvmj5DlvpfotorlpJrotorpmr7ooqvmjKTmjok8L3RleHQ+CiAgICA8dGV4dCB4PSIxMDUyIiB5PSIyODIiIGZpbGw9IiNhMTYyMDciPuiiq+mqjOivgei/h+S4pOasoSDihpIg5qCH5oiQ44CM6K6w5b6X5b6I54mi44CNPC90ZXh0PgoKICAgIDxyZWN0IHg9IjEwMzYiIHk9IjMwOCIgd2lkdGg9IjMxNiIgaGVpZ2h0PSI4MiIgcng9IjEyIiBmaWxsPSIjZmZmYmViIiBzdHJva2U9IiNmY2QzNGQiLz4KICAgIDx0ZXh0IHg9IjEwNTIiIHk9IjMzMiIgZm9udC1zaXplPSIxNCIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzkyNDAwZSI+5LiA5qyh5pS55Y+jPC90ZXh0PgogICAgPHRleHQgeD0iMTA1MiIgeT0iMzU0IiBmaWxsPSIjNzgzNTBmIj7ml6fnmoTpgqPlj6XmoIfmiJDjgIzooqvmjqjnv7vjgI3vvIzmlrDnmoTpgqPlj6XpobbkuIo8L3RleHQ+CiAgICA8dGV4dCB4PSIxMDUyIiB5PSIzNzYiIGZpbGw9IiNhMTYyMDciPuS4jeaUueWGmeWOhuWPsu+8jOWPqui/veWKoOS4gOadoe+8iOS6i+S7tua1geWPquWinuS4jeaUue+8iTwvdGV4dD4KCiAgICA8cmVjdCB4PSIxMDM2IiB5PSI0MDIiIHdpZHRoPSIzMTYiIGhlaWdodD0iMTAwIiByeD0iMTIiIGZpbGw9IiNmZWYyZjIiIHN0cm9rZT0iI2ZjYTVhNSIvPgogICAgPHRleHQgeD0iMTA1MiIgeT0iNDI2IiBmb250LXNpemU9IjE0IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjOTkxYjFiIj7kuIDpgZPnlqQ8L3RleHQ+CiAgICA8dGV4dCB4PSIxMDUyIiB5PSI0NDgiIGZpbGw9IiM3ZjFkMWQiPuaYjuehruaLkue7nSDihpIg6KKr6aG25Zue5p2lIC8g5L2g5Zug5q2k6Zq+6L+HIOKGkiDlpbnlkI7mnaXov5jmmK/orqnkuoY8L3RleHQ+CiAgICA8dGV4dCB4PSIxMDUyIiB5PSI0NzAiIGZpbGw9IiNiOTFjMWMiPuawuOS4jeaKmOWPoO+8m+WQjOexu+aDheWig+WFiOWbnuW8le+8jOmAvOWluemdouWvuTwvdGV4dD4KICAgIDx0ZXh0IHg9IjEwNTIiIHk9IjQ5MCIgZmlsbD0iI2I5MWMxYyI+5oOz6YCa5Y+q6IO96Z2g5LiA5qyh5bimIHJlZnMg55qE5pS55YaZPC90ZXh0PgoKICAgIDxyZWN0IHg9IjEwMzYiIHk9IjUxNCIgd2lkdGg9IjMxNiIgaGVpZ2h0PSIxMDAiIHJ4PSIxMiIgZmlsbD0iI2Y1ZjNmZiIgc3Ryb2tlPSIjYzRiNWZkIi8+CiAgICA8dGV4dCB4PSIxMDUyIiB5PSI1MzgiIGZvbnQtc2l6ZT0iMTQiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiM1YjIxYjYiPuS4gOWkhOefm+ebvjwvdGV4dD4KICAgIDx0ZXh0IHg9IjEwNTIiIHk9IjU2MCIgZmlsbD0iIzRjMWQ5NSI+5Lik5Y+l6K+d5LiN6IO95ZCM5pe2566X5pWw77yM5L2G5LiA5p2h6YO95rKh5YigPC90ZXh0PgogICAgPHRleHQgeD0iMTA1MiIgeT0iNTgyIiBmaWxsPSIjNGMxZDk1Ij7lhpnov5vouqvku73mlofmoaMg4oaSIOWlueWPr+S7peadpemXruS9oOWTquS4quWvuTwvdGV4dD4KICAgIDx0ZXh0IHg9IjEwNTIiIHk9IjYwMiIgZmlsbD0iIzZkMjhkOSI+5oOz6YCa5LmL5YmN77yM6L+Z5aSE55+b55u+5LiA55u05pGG552APC90ZXh0PgogIDwvZz4KCiAgPCEtLSA9PT09PT09PT09PT0g5Zub5Liq6Zi25q61ID09PT09PT09PT09PSAtLT4KICA8bGluZSB4MT0iNDgiIHkxPSI2NDgiIHgyPSIxMzUyIiB5Mj0iNjQ4IiBzdHJva2U9IiNlNWU3ZWIiLz4KICA8dGV4dCB4PSI0OCIgeT0iNjg2IiBmb250LXNpemU9IjE3IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMTExODI3Ij7lm5vkuKrpmLbmrrXmjInlpKnmjqjov5vvvIzkuInkuKrnk7bpoojopoHlpbnoh6rlt7HotbA8L3RleHQ+CiAgPHRleHQgeD0iNDcwIiB5PSI2ODYiIGZvbnQtc2l6ZT0iMTIuNSIgZmlsbD0iIzljYTNhZiI+5aSp5pWw5Yiw5LqG44CB6Zeo5rKh6L+H77ya5YWc5bqV5pS+6KGM77yM5L2G5YWc5bqV5LiN566X55yf6L+H77yb56uL5Zy66KaB5LiJ6YGT6Zeo6YO955yf6L+H44CCPC90ZXh0PgoKICA8ZyBmb250LXNpemU9IjEyLjUiPgogICAgPHJlY3QgeD0iNDgiIHk9IjcwOCIgd2lkdGg9IjMwMCIgaGVpZ2h0PSI3OCIgcng9IjEyIiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiNkMWQ1ZGIiLz4KICAgIDx0ZXh0IHg9IjY2IiB5PSI3MzgiIGZvbnQtc2l6ZT0iMTUuNSIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzBmNzY2ZSI+MSDkv6Hku7s8L3RleHQ+CiAgICA8dGV4dCB4PSI2NiIgeT0iNzY0IiBmaWxsPSIjNmI3MjgwIj7nk7bpoojvvJroh7PlsJHkuIDmnaHoh6rlt7HnmoTliKTmlq08L3RleHQ+CgogICAgPHJlY3QgeD0iMzc4IiB5PSI3MDgiIHdpZHRoPSIzMDAiIGhlaWdodD0iNzgiIHJ4PSIxMiIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjZDFkNWRiIi8+CiAgICA8dGV4dCB4PSIzOTYiIHk9IjczOCIgZm9udC1zaXplPSIxNS41IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMGY3NjZlIj4yIOiHquS4uzwvdGV4dD4KICAgIDx0ZXh0IHg9IjM5NiIgeT0iNzY0IiBmaWxsPSIjNmI3MjgwIj7nk7bpoojvvJrnnJ/nmoTmi5Lnu53ov4fkuKTku7bkuos8L3RleHQ+CgogICAgPHJlY3QgeD0iNzA4IiB5PSI3MDgiIHdpZHRoPSIzMDAiIGhlaWdodD0iNzgiIHJ4PSIxMiIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjZDFkNWRiIi8+CiAgICA8dGV4dCB4PSI3MjYiIHk9IjczOCIgZm9udC1zaXplPSIxNS41IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMGY3NjZlIj4zIOS4u+WKqDwvdGV4dD4KICAgIDx0ZXh0IHg9IjcyNiIgeT0iNzY0IiBmaWxsPSIjNmI3MjgwIj7nk7bpoojvvJrkuKTmrKHmjqjnv7voh6rlt7HnmoTliKTmlq08L3RleHQ+CgogICAgPHJlY3QgeD0iMTAzOCIgeT0iNzA4IiB3aWR0aD0iMzE0IiBoZWlnaHQ9Ijc4IiByeD0iMTIiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iI2QxZDVkYiIvPgogICAgPHRleHQgeD0iMTA1NiIgeT0iNzM4IiBmb250LXNpemU9IjE1LjUiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiMwZjc2NmUiPjQg5pW05ZCIPC90ZXh0PgogICAgPHRleHQgeD0iMTA1NiIgeT0iNzY0IiBmaWxsPSIjNmI3MjgwIj7nk7bpoojvvJrlm57lpLTnnIvvvIzlj5HnjrDoh6rlt7Hlj5jkuoY8L3RleHQ+CiAgPC9nPgoKICA8ZyBzdHJva2U9IiMwZDk0ODgiIHN0cm9rZS13aWR0aD0iMS42IiBmaWxsPSJub25lIiBtYXJrZXItZW5kPSJ1cmwoI2Fycm93KSIgb3BhY2l0eT0iMC42Ij4KICAgIDxwYXRoIGQ9Ik0zNTIgNzQ3IEggMzcyIi8+CiAgICA8cGF0aCBkPSJNNjgyIDc0NyBIIDcwMiIvPgogICAgPHBhdGggZD0iTTEwMTIgNzQ3IEggMTAzMiIvPgogIDwvZz4KCiAgPCEtLSDpmLbmrrUg4oaSIOeri+WcuiDnmoTov57nur8gLS0+CiAgPHBhdGggZD0iTTExOTUgNzkwIFYgODM4IiBmaWxsPSJub25lIiBzdHJva2U9IiNiNDUzMDkiIHN0cm9rZS13aWR0aD0iMiIgbWFya2VyLWVuZD0idXJsKCNhcnJvd1N0YW5jZSkiIG9wYWNpdHk9IjAuNzUiLz4KICA8dGV4dCB4PSIxMTc4IiB5PSI4MTgiIHRleHQtYW5jaG9yPSJlbmQiIGZvbnQtc2l6ZT0iMTIuNSIgZmlsbD0iI2I0NTMwOSI+6LWw5a6M5omN5pyJPC90ZXh0PgoKICA8IS0tID09PT09PT09PT09PSDnq4vlnLrvvIjmmL7nnLznmoTkuIDlnZfvvIzkuI3mmK/lupXpg6jkuIDooYzlrZfvvIkgPT09PT09PT09PT09IC0tPgogIDxyZWN0IHg9IjQ4IiB5PSI4NDYiIHdpZHRoPSIxMzA0IiBoZWlnaHQ9IjE4NCIgcng9IjE4IiBmaWxsPSJ1cmwoI3N0YW5jZUZpbGwpIiBzdHJva2U9IiM1ZWVhZDQiIHN0cm9rZS13aWR0aD0iMS40Ii8+CiAgPHJlY3QgeD0iNDgiIHk9Ijg0NiIgd2lkdGg9IjkiIGhlaWdodD0iMTg0IiByeD0iNCIgZmlsbD0iIzBkOTQ4OCIvPgoKICA8dGV4dCB4PSI4OCIgeT0iODkyIiBmb250LXNpemU9IjI0IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMGY3NjZlIj7kuInpgZPnk7bpoojpg73nnJ/ov4fkuYvlkI7plb/lh7rmnaXnmoTvvJrnq4vlnLrmuIXljZU8L3RleHQ+CiAgPHRleHQgeD0iODgiIHk9IjkyMCIgZm9udC1zaXplPSIxMyIgZmlsbD0iIzBmNzY2ZSI+5Zub5Liq6Zi25q615Yiw5q2k5Li65q2i77yM5LmL5ZCO5LiN5YaN5Yqg6Zi25q6144CB5Lmf5rKh5pyJ44CM6YCa5YWz44CN4oCU4oCU5b6A5ZCO5LiA55u05Y+Y5Y6a55qE5bCx5piv6L+Z5LiA5byg5riF5Y2V44CCPC90ZXh0PgoKICA8ZyBmb250LXNpemU9IjEzIj4KICAgIDx0ZXh0IHg9Ijg4IiB5PSI5NTYiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiMxMTVlNTkiPuS7gOS5iOeul+S4gOadoeeri+WcujwvdGV4dD4KICAgIDx0ZXh0IHg9Ijg4IiB5PSI5ODAiIGZpbGw9IiMxMzRlNGEiPuWQjOS4gOexu+S6i+OAgeS4pOasoeivtOi/h+S4gOagt+eahOingueCue+8mzwvdGV4dD4KICAgIDx0ZXh0IHg9Ijg4IiB5PSIxMDAyIiBmaWxsPSIjMTM0ZTRhIj7miJbogIXov5nku7bkuovkuIrlh7rnjrDov4fnlqTvvIjmoL3ov4fkuIDmrKHvvInjgII8L3RleHQ+CgogICAgPHRleHQgeD0iNTAwIiB5PSI5NTYiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiMxMTVlNTkiPuWug+mVv+S7gOS5iOagtzwvdGV4dD4KICAgIDx0ZXh0IHg9IjUwMCIgeT0iOTgwIiBmaWxsPSIjMTM0ZTRhIj7llpzmrKLku4DkuYjjgIHnu53kuI3lgZrlk6rlh6Dku7bkuovvvJs8L3RleHQ+CiAgICA8dGV4dCB4PSI1MDAiIHk9IjEwMDIiIGZpbGw9IiMxMzRlNGEiPuS4gOadoeS4gOWPpe+8jOS4jeW4puasoeaVsOOAgeS4jeW4puadg+mHjeOAgjwvdGV4dD4KCiAgICA8dGV4dCB4PSI5MTYiIHk9Ijk1NiIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzExNWU1OSI+5oCO5LmI5omN5LiN5Lya6KKr5byE5LiiPC90ZXh0PgogICAgPHRleHQgeD0iOTE2IiB5PSI5ODAiIGZpbGw9IiMxMzRlNGEiPuWGmei/m+i6q+S7veaWh+aho+eahOaguOW/g+aute+8jOS4jeWPguS4juaKmOWPoO+8mzwvdGV4dD4KICAgIDx0ZXh0IHg9IjkxNiIgeT0iMTAwMiIgZmlsbD0iIzEzNGU0YSI+6KKr6KOB5o6J5LiA5qyh77yM5aW55Zyo5ZCM57G75oOF5aKD6YeM5bCx5Lya6YeN5paw5ryU5LiA6YGN44CCPC90ZXh0PgogIDwvZz4KCiAgPCEtLSA9PT09PT09PT09PT0g5Zu+5rOo77yI5LiO5LiK5Zu+55WZ6Laz6Ze06Led77yJID09PT09PT09PT09PSAtLT4KICA8bGluZSB4MT0iNDgiIHkxPSIxMDY4IiB4Mj0iMTM1MiIgeTI9IjEwNjgiIHN0cm9rZT0iI2U1ZTdlYiIvPgoKICA8dGV4dCB4PSI0OCIgeT0iMTEwMCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjOWNhM2FmIj7nkIborrrlh7rlpITvvJrkupTmraXlvqrnjq8g4oaQIEtvbGIg57uP6aqM5a2m5Lmg5ZyI77yIMTk4NO+8ie+8iyBQaWFnZXQg5aSx6KGh77yIMTkzNu+8ie+8m+Wbm+S4qumYtuautSDihpAgQm93bGJ5IOS+neaBi+eQhuiuuu+8iDE5NjnvvInvvI8gRXJpa3NvbiDlv4PnkIbnpL7kvJrlj5HlsZXvvIgxOTUw77yJPC90ZXh0PgogIDx0ZXh0IHg9IjQ4IiB5PSIxMTIyIiBmb250LXNpemU9IjEyLjUiIGZpbGw9IiM5Y2EzYWYiPuefm+ebvuS4juaUueWGmSDihpAgRmVzdGluZ2VyIOiupOefpeWkseiwg++8iDE5NTfvvInvvIsgQmFydGxldHQg6YeN5p6E6K6w5b+G77yIMTkzMu+8ie+8m+eWpOS4juS7o+S7t+S4jueri+WcuiDihpAgRGV3ZXkg57uP6aqM6L+e57ut5oCn77yIMTkzOO+8ie+8iyBTY2jDtm4g5Y+N5oCd5oCn5a6e6Le177yIMTk4M++8iTwvdGV4dD4KICA8dGV4dCB4PSI0OCIgeT0iMTE0NCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjOWNhM2FmIj7or5rlrp7or7TmmI7vvJrov5nmmK/lgJ/ov5nkupvnkIborrrlvZPorr7orqHpqqjmnrbvvIzkuI3mmK/lnKjlgZrlv4PnkIblrablrp7pqozvvJvlm77kuK3mr4/kuKrmnLrliLbpg73og73lnKjkuovku7bmtYHph4zmib7liLDlr7nlupTorrDlvZXvvIzkuI3mmK/kvLDnmoTjgII8L3RleHQ+Cjwvc3ZnPgo=", '认知构建循环：五步循环、四阶段与三道瓶颈',
            S('图一：表态 → 撞上 → 落差 → 改写 → 回顾。左边是她每天会撞上的事，右边是循环结束后留下的东西，底部是四个阶段与三道成长瓶颈，最后一块是走完才长出来的立场清单'), '0 0 18px'),
          zoomable("data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNDAwIDk4MCIgd2lkdGg9IjE0MDAiIGhlaWdodD0iOTgwIiBmb250LWZhbWlseT0iJ1NlZ29lIFVJJywnUGluZ0ZhbmcgU0MnLCdNaWNyb3NvZnQgWWFIZWknLHNhbnMtc2VyaWYiPgogIDxkZWZzPgogICAgPGxpbmVhckdyYWRpZW50IGlkPSJiZzIiIHgxPSIwIiB5MT0iMCIgeDI9IjAiIHkyPSIxIj4KICAgICAgPHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjZmJmYWY3Ii8+CiAgICAgIDxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iI2Y1ZjFlOSIvPgogICAgPC9saW5lYXJHcmFkaWVudD4KICAgIDxsaW5lYXJHcmFkaWVudCBpZD0icG9vbCIgeDE9IjAiIHkxPSIwIiB4Mj0iMSIgeTI9IjAiPgogICAgICA8c3RvcCBvZmZzZXQ9IjAiIHN0b3AtY29sb3I9IiNmZGU2OGEiLz4KICAgICAgPHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjZmJiZjI0Ii8+CiAgICA8L2xpbmVhckdyYWRpZW50PgogICAgPG1hcmtlciBpZD0iYTIiIHZpZXdCb3g9IjAgMCAxMCAxMCIgcmVmWD0iOCIgcmVmWT0iNSIgbWFya2VyV2lkdGg9IjciIG1hcmtlckhlaWdodD0iNyIgb3JpZW50PSJhdXRvLXN0YXJ0LXJldmVyc2UiPgogICAgICA8cGF0aCBkPSJNMCwwIEwxMCw1IEwwLDEwIHoiIGZpbGw9IiNiNDUzMDkiLz4KICAgIDwvbWFya2VyPgogICAgPGZpbHRlciBpZD0ic29mdDIiIHg9Ii0yMCUiIHk9Ii0yMCUiIHdpZHRoPSIxNDAlIiBoZWlnaHQ9IjE0MCUiPgogICAgICA8ZmVEcm9wU2hhZG93IGR4PSIwIiBkeT0iMiIgc3RkRGV2aWF0aW9uPSI2IiBmbG9vZC1jb2xvcj0iIzFmMjkzNyIgZmxvb2Qtb3BhY2l0eT0iMC4wOCIvPgogICAgPC9maWx0ZXI+CiAgPC9kZWZzPgoKICA8cmVjdCB3aWR0aD0iMTQwMCIgaGVpZ2h0PSI5ODAiIGZpbGw9InVybCgjYmcyKSIvPgoKICA8dGV4dCB4PSI2NCIgeT0iODYiIGZvbnQtc2l6ZT0iNDIiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiMxMTE4MjciPumBl+W/mOaYr+aAjuS5iOWPkeeUn+eahDwvdGV4dD4KICA8dGV4dCB4PSI2NCIgeT0iMTI2IiBmb250LXNpemU9IjE5IiBmaWxsPSIjNmI3MjgwIj7kuI3mmK/liKDmjonvvIzmmK/kuI3lho3mkYblnKjnnLzliY3vvJrlhYjmjInmmL7okZfmgKfmjpLluo/vvIzlho3mjInpooTnrpfmkYbmlL7vvIzmkYbkuI3kuIvnmoTmipjmiJDkuIDooYzigJTigJTljp/mlofkuIDmnaHmsqHkuKLjgII8L3RleHQ+CiAgPGxpbmUgeDE9IjY0IiB5MT0iMTUwIiB4Mj0iMTMzNiIgeTI9IjE1MCIgc3Ryb2tlPSIjZTVlN2ViIiBzdHJva2Utd2lkdGg9IjEiLz4KCiAgPCEtLSDlt6bvvJrorqTnn6XmsaAgLS0+CiAgPGc+CiAgICA8dGV4dCB4PSI2NCIgeT0iMTk2IiBmb250LXNpemU9IjE3IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjYjQ1MzA5Ij7lpbnov5nkupvlubTmlJLkuIvnmoTliKTmlq08L3RleHQ+CiAgICA8dGV4dCB4PSI2NCIgeT0iMjIwIiBmb250LXNpemU9IjEzIiBmaWxsPSIjOWNhM2FmIj7mnaHmlbDlj6rlop7kuI3lh4/vvIjkuovku7bmtYHlj6rov73liqDjgIHkuI3mlLnlhpnvvIk8L3RleHQ+CgogICAgPGcgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjNzgzNTBmIj4KICAgICAgPHJlY3QgeD0iNjQiIHk9IjIzOCIgd2lkdGg9IjMwMCIgaGVpZ2h0PSIzMCIgcng9IjYiIGZpbGw9InVybCgjcG9vbCkiLz4KICAgICAgPHRleHQgeD0iNzYiIHk9IjI1OCI+5Yik5patIOKRoCDmj5Dov4cgNSDmrKEgwrcg6KKr6aqM6K+BIDMg5qyhPC90ZXh0PgogICAgICA8cmVjdCB4PSI2NCIgeT0iMjc2IiB3aWR0aD0iMjUyIiBoZWlnaHQ9IjI2IiByeD0iNiIgZmlsbD0iI2ZkZTY4YSIvPgogICAgICA8dGV4dCB4PSI3NiIgeT0iMjk0Ij7liKTmlq0g4pGhIOaPkOi/hyA0IOasoTwvdGV4dD4KICAgICAgPHJlY3QgeD0iNjQiIHk9IjMxMCIgd2lkdGg9IjIyMiIgaGVpZ2h0PSIyNiIgcng9IjYiIGZpbGw9IiNmZGU2OGEiLz4KICAgICAgPHRleHQgeD0iNzYiIHk9IjMyOCI+5Yik5patIOKRoiDmj5Dov4cgMyDmrKE8L3RleHQ+CiAgICAgIDxyZWN0IHg9IjY0IiB5PSIzNDQiIHdpZHRoPSIxODYiIGhlaWdodD0iMjYiIHJ4PSI2IiBmaWxsPSIjZmVmM2M3Ii8+CiAgICAgIDx0ZXh0IHg9Ijc2IiB5PSIzNjIiPuWIpOaWrSDikaMg6KKr6aqM6K+BIDIg5qyhPC90ZXh0PgogICAgICA8cmVjdCB4PSI2NCIgeT0iMzc4IiB3aWR0aD0iMTU4IiBoZWlnaHQ9IjI2IiByeD0iNiIgZmlsbD0iI2ZlZjNjNyIvPgogICAgICA8dGV4dCB4PSI3NiIgeT0iMzk2Ij7liKTmlq0g4pGkIOaPkOi/hyAyIOasoTwvdGV4dD4KICAgICAgPHJlY3QgeD0iNjQiIHk9IjQxMiIgd2lkdGg9IjEzMiIgaGVpZ2h0PSIyNiIgcng9IjYiIGZpbGw9IiNmZmZiZWIiLz4KICAgICAgPHRleHQgeD0iNzYiIHk9IjQzMCI+5Yik5patIOKRpTwvdGV4dD4KICAgICAgPHJlY3QgeD0iNjQiIHk9IjQ0NiIgd2lkdGg9IjExMiIgaGVpZ2h0PSIyNiIgcng9IjYiIGZpbGw9IiNmZmZiZWIiLz4KICAgICAgPHRleHQgeD0iNzYiIHk9IjQ2NCI+5Yik5patIOKRpjwvdGV4dD4KICAgICAgPHJlY3QgeD0iNjQiIHk9IjQ4MCIgd2lkdGg9Ijk2IiBoZWlnaHQ9IjI2IiByeD0iNiIgZmlsbD0iI2ZmZmJlYiIvPgogICAgICA8dGV4dCB4PSI3NiIgeT0iNDk4Ij7liKTmlq0g4pGnPC90ZXh0PgogICAgICA8cmVjdCB4PSI2NCIgeT0iNTE0IiB3aWR0aD0iOTYiIGhlaWdodD0iMjYiIHJ4PSI2IiBmaWxsPSIjZmZmYmViIi8+CiAgICAgIDx0ZXh0IHg9Ijc2IiB5PSI1MzIiPuWIpOaWrSDikag8L3RleHQ+CiAgICAgIDxyZWN0IHg9IjY0IiB5PSI1NDgiIHdpZHRoPSI5NiIgaGVpZ2h0PSIyNiIgcng9IjYiIGZpbGw9IiNmZmZiZWIiLz4KICAgICAgPHRleHQgeD0iNzYiIHk9IjU2NiI+5Yik5patIOKRqTwvdGV4dD4KICAgICAgPHJlY3QgeD0iNjQiIHk9IjU4MiIgd2lkdGg9Ijk2IiBoZWlnaHQ9IjI2IiByeD0iNiIgZmlsbD0iI2ZmZmJlYiIvPgogICAgICA8dGV4dCB4PSI3NiIgeT0iNjAwIj7liKTmlq0g4pGqPC90ZXh0PgogICAgICA8cmVjdCB4PSI2NCIgeT0iNjE2IiB3aWR0aD0iOTYiIGhlaWdodD0iMjYiIHJ4PSI2IiBmaWxsPSIjZmZmYmViIi8+CiAgICAgIDx0ZXh0IHg9Ijc2IiB5PSI2MzQiPuWIpOaWrSDikas8L3RleHQ+CiAgICA8L2c+CgogICAgPGcgZm9udC1zaXplPSIxMiI+CiAgICAgIDxyZWN0IHg9IjY0IiB5PSI2NjYiIHdpZHRoPSIxNTAiIGhlaWdodD0iMjgiIHJ4PSIxNCIgZmlsbD0iI2ZlZjJmMiIgc3Ryb2tlPSIjZmNhNWE1Ii8+CiAgICAgIDx0ZXh0IHg9IjEzOSIgeT0iNjg1IiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmaWxsPSIjOTkxYjFiIj7lhbbkuK3kuIDpgZPnlqQ8L3RleHQ+CiAgICAgIDx0ZXh0IHg9IjIyNiIgeT0iNjg1IiBmb250LXNpemU9IjExLjUiIGZpbGw9IiNiNDUzMDkiPuawuOS4jeaKmOWPoDwvdGV4dD4KCiAgICAgIDxyZWN0IHg9IjY0IiB5PSI3MDQiIHdpZHRoPSIxNTAiIGhlaWdodD0iMjgiIHJ4PSIxNCIgZmlsbD0iI2VjZmRmNSIgc3Ryb2tlPSIjNmVlN2I3Ii8+CiAgICAgIDx0ZXh0IHg9IjEzOSIgeT0iNzIzIiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmaWxsPSIjMDY1ZjQ2Ij7orrDlvpflvojniaI8L3RleHQ+CiAgICAgIDx0ZXh0IHg9IjIyNiIgeT0iNzIzIiBmb250LXNpemU9IjExLjUiIGZpbGw9IiNiNDUzMDkiPuS4jeeul+i/m+OAjOabtOaXqeS7peWJjeOAjTwvdGV4dD4KICAgIDwvZz4KCiAgICA8cGF0aCBkPSJNMzcyIDQzMCBDIDQxMCA0MzAsIDQxMCA0MzAsIDQ0NiA0MzAiIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2I0NTMwOSIgc3Ryb2tlLXdpZHRoPSIyIiBtYXJrZXItZW5kPSJ1cmwoI2EyKSIgb3BhY2l0eT0iMC42Ii8+CiAgPC9nPgoKICA8IS0tIOS4re+8muaYvuiRl+aAp+aJk+WIhiAtLT4KICA8Zz4KICAgIDxyZWN0IHg9IjQ0NiIgeT0iMjM4IiB3aWR0aD0iMjg2IiBoZWlnaHQ9IjM5OCIgcng9IjE2IiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiNlNWU3ZWIiIGZpbHRlcj0idXJsKCNzb2Z0MikiLz4KICAgIDx0ZXh0IHg9IjQ3MCIgeT0iMjc0IiBmb250LXNpemU9IjE2IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMTExODI3Ij7lhYjnrpfjgIzmnInlpJrph43jgI08L3RleHQ+CiAgICA8dGV4dCB4PSI0NzAiIHk9IjI5OCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjNmI3MjgwIj7kuInkuKrlm6DlrZDvvIzkuIDmrKHnm7jliqDvvIzkuI3osIPmqKHlnos8L3RleHQ+CgogICAgPGcgZm9udC1zaXplPSIxMyI+CiAgICAgIDxyZWN0IHg9IjQ3MCIgeT0iMzE4IiB3aWR0aD0iMjM4IiBoZWlnaHQ9IjY2IiByeD0iMTAiIGZpbGw9IiNmOWZhZmIiLz4KICAgICAgPHRleHQgeD0iNDg2IiB5PSIzNDQiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiMwZjc2NmUiPuiiq+aPkOi/h+WHoOasoTwvdGV4dD4KICAgICAgPHRleHQgeD0iNDg2IiB5PSIzNjYiIGZpbGw9IiM2YjcyODAiPuWQjOS4gOWPpeivneWPjeWkjeivtCDihpIg5p2D6YeN5LiK5Y2HPC90ZXh0PgoKICAgICAgPHJlY3QgeD0iNDcwIiB5PSIzOTYiIHdpZHRoPSIyMzgiIGhlaWdodD0iNjYiIHJ4PSIxMCIgZmlsbD0iI2Y5ZmFmYiIvPgogICAgICA8dGV4dCB4PSI0ODYiIHk9IjQyMiIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzBmNzY2ZSI+6KKr6aqM6K+B5Yeg5qyhPC90ZXh0PgogICAgICA8dGV4dCB4PSI0ODYiIHk9IjQ0NCIgZmlsbD0iIzZiNzI4MCI+5aW56Ieq5bex6K+V6L+H44CB56Gu6K6k6L+HIOKGkiDlho3kuIrljYc8L3RleHQ+CgogICAgICA8cmVjdCB4PSI0NzAiIHk9IjQ3NCIgd2lkdGg9IjIzOCIgaGVpZ2h0PSI2NiIgcng9IjEwIiBmaWxsPSIjZjlmYWZiIi8+CiAgICAgIDx0ZXh0IHg9IjQ4NiIgeT0iNTAwIiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMGY3NjZlIj7mmK/kuI3mmK/nlqQgLyDmnInnn5vnm748L3RleHQ+CiAgICAgIDx0ZXh0IHg9IjQ4NiIgeT0iNTIyIiBmaWxsPSIjNmI3MjgwIj7nlqTnm7TmjqXnva7pobbvvJvnn5vnm77ljZXni6zmkYblh7rmnaU8L3RleHQ+CiAgICA8L2c+CgogICAgPHJlY3QgeD0iNDcwIiB5PSI1NTYiIHdpZHRoPSIyMzgiIGhlaWdodD0iNTgiIHJ4PSIxMCIgZmlsbD0iI2VjZmRmNSIgc3Ryb2tlPSIjNmVlN2I3Ii8+CiAgICA8dGV4dCB4PSI0ODYiIHk9IjU4MCIgZm9udC1zaXplPSIxMyIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzA2NWY0NiI+5o+Q6L+HIOKJpSAzIOasoSDmiJYg6aqM6K+BIOKJpSAyIOasoTwvdGV4dD4KICAgIDx0ZXh0IHg9IjQ4NiIgeT0iNjAyIiBmb250LXNpemU9IjEyLjUiIGZpbGw9IiMwNDc4NTciPuKGkiDmoIfmiJDjgIzorrDlvpflvojniaLjgI3vvIzkuI3lj4LkuI7mipjlj6A8L3RleHQ+CiAgPC9nPgoKICA8IS0tIOWPs++8mui/meS4gOasoeWlueeci+W+l+ingeeahCAtLT4KICA8Zz4KICAgIDxyZWN0IHg9Ijc2NCIgeT0iMjM4IiB3aWR0aD0iNTcyIiBoZWlnaHQ9IjQ4NiIgcng9IjE2IiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiNlNWU3ZWIiIGZpbHRlcj0idXJsKCNzb2Z0MikiLz4KICAgIDx0ZXh0IHg9Ijc5MiIgeT0iMjc0IiBmb250LXNpemU9IjE2IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMTExODI3Ij7ov5nkuIDmrKHnnJ/mraPmkYblnKjlpbnnnLzliY3nmoQ8L3RleHQ+CiAgICA8dGV4dCB4PSI3OTIiIHk9IjI5OCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjNmI3MjgwIj7ouqvku73mlofmoaPvvJrpu5jorqQgMjgwMCDlrZfpooTnrpfvvIzotoXkuoblsLHmjInkuIvpnaLnmoTpobrluo/mkYY8L3RleHQ+CgogICAgPCEtLSDmoLjlv4PmrrUgLS0+CiAgICA8cmVjdCB4PSI3OTIiIHk9IjMxNCIgd2lkdGg9IjUxNiIgaGVpZ2h0PSIxMTIiIHJ4PSIxMCIgZmlsbD0iI2ZlZjJmMiIgc3Ryb2tlPSIjZmVjYWNhIi8+CiAgICA8dGV4dCB4PSI4MTAiIHk9IjM0MCIgZm9udC1zaXplPSIxMy41IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjOTkxYjFiIj7moLjlv4PmrrXvvJrmsLjov5zkuI3oo4E8L3RleHQ+CiAgICA8dGV4dCB4PSI4MTAiIHk9IjM2NCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjN2YxZDFkIj7kvaDmmK/osIEgwrcg5Zub5p2h5LiN6IO95YGa55qEIMK3IOS9oOiHs+S7iuayoeaDs+mAmueahOS6iyDCtyDkuKTlj6Xor53lr7nkuI3kuIo8L3RleHQ+CiAgICA8dGV4dCB4PSI4MTAiIHk9IjM4NiIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjYjkxYzFjIj7nlqTlkoznn5vnm77lv4XpobvkuIDnm7TlnKjigJTigJTlroPku6zmraPmmK/jgIzkurrmoLzjgI3lkozjgIzml6Xlv5fjgI3nmoTljLrliKs8L3RleHQ+CiAgICA8dGV4dCB4PSI4MTAiIHk9IjQwOCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjOWNhM2FmIj7vvIjlr7nlupTku6PnoIHvvJphc3NlbWJsZSgpIOmHjCBrZWVwOnRydWUg55qE5q6177yJPC90ZXh0PgoKICAgIDwhLS0g6YCQ5p2hIC0tPgogICAgPHJlY3QgeD0iNzkyIiB5PSI0MzgiIHdpZHRoPSI1MTYiIGhlaWdodD0iMTA0IiByeD0iMTAiIGZpbGw9IiNmMGZkZmEiIHN0cm9rZT0iIzk5ZjZlNCIvPgogICAgPHRleHQgeD0iODEwIiB5PSI0NjQiIGZvbnQtc2l6ZT0iMTMuNSIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzBmNzY2ZSI+5YmNIDMg5p2h77ya5LiA5p2h5LiA6KGM77yM5pW05Y+l5Y6f6K+dPC90ZXh0PgogICAgPHRleHQgeD0iODEwIiB5PSI0OTAiIGZvbnQtc2l6ZT0iMTIuNSIgZmlsbD0iIzEzNGU0YSI+LSDmiJHop4nlvpfkuIDmlbTlnZflnLDnnIvop4bpopHmr5Tot7PnnYDnnIvlpb08L3RleHQ+CiAgICA8dGV4dCB4PSI4MTAiIHk9IjUxMiIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjMTM0ZTRhIj4tIOaIkeS4jeWkquS8muivtOivne+8jOS9huaIkeS4jeaDs+WtpumCo+enjeWchua7kTwvdGV4dD4KICAgIDx0ZXh0IHg9IjgxMCIgeT0iNTM0IiBmb250LXNpemU9IjEyLjUiIGZpbGw9IiMxMzRlNGEiPi0g6KKr5Lq65Y+N5aSN6L+9552A6Zeu77yM5oiR5Lya5YWI6YCA5LiA5q2lPC90ZXh0PgoKICAgIDwhLS0g5Y6L5LiA6KGMIC0tPgogICAgPHJlY3QgeD0iNzkyIiB5PSI1NTQiIHdpZHRoPSI1MTYiIGhlaWdodD0iNzIiIHJ4PSIxMCIgZmlsbD0iI2ZmZmJlYiIgc3Ryb2tlPSIjZmRlNjhhIi8+CiAgICA8dGV4dCB4PSI4MTAiIHk9IjU4MCIgZm9udC1zaXplPSIxMy41IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjOTI0MDBlIj7mjqXnnYAgMyDmnaHvvJrmjKTmiJDkuIDooYzvvIzkv53nlZnlvbHlrZA8L3RleHQ+CiAgICA8dGV4dCB4PSI4MTAiIHk9IjYwNCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjNzgzNTBmIj4tIOWIpOaWrSDikaPvvJvliKTmlq0g4pGk77yb5Yik5patIOKRpe+8iOS4gOihjOacgOWkmiAyMDAg5a2X77yM6LaF5LqG5oiq5pat77yJPC90ZXh0PgoKICAgIDwhLS0g5pu05pepIC0tPgogICAgPHJlY3QgeD0iNzkyIiB5PSI2MzgiIHdpZHRoPSI1MTYiIGhlaWdodD0iNjYiIHJ4PSIxMCIgZmlsbD0iI2Y5ZmFmYiIgc3Ryb2tlPSIjZTVlN2ViIi8+CiAgICA8dGV4dCB4PSI4MTAiIHk9IjY2NCIgZm9udC1zaXplPSIxMy41IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMzc0MTUxIj7mm7Tml6nnmoTvvJrlj6rliankuIDlj6XkuqTku6M8L3RleHQ+CiAgICA8dGV4dCB4PSI4MTAiIHk9IjY4OCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjNmI3MjgwIj7vvIjov5jmnIkgNiDmnaHmm7Tml6nnmoTvvIzkvaDorrDkuI3muIXljp/or53kuobvvIk8L3RleHQ+CiAgPC9nPgoKICA8IS0tIOW6lemDqO+8muaKmOWPoOKJoOWIoOmZpCAtLT4KICA8Zz4KICAgIDxsaW5lIHgxPSI2NCIgeTE9Ijc0MiIgeDI9IjEzMzYiIHkyPSI3NDIiIHN0cm9rZT0iI2U1ZTdlYiIgc3Ryb2tlLXdpZHRoPSIxIi8+CiAgICA8dGV4dCB4PSI2NCIgeT0iNzgyIiBmb250LXNpemU9IjE3IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMTExODI3Ij7mipjlj6Ag4omgIOWIoOmZpO+8muS4ieS7tuS6i+WQjOaXtuaIkOerizwvdGV4dD4KCiAgICA8ZyBmb250LXNpemU9IjEzIj4KICAgICAgPHJlY3QgeD0iNjQiIHk9IjgwMiIgd2lkdGg9IjM5OCIgaGVpZ2h0PSIxMTIiIHJ4PSIxMiIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjZTVlN2ViIi8+CiAgICAgIDx0ZXh0IHg9Ijg0IiB5PSI4MzAiIGZvbnQtc2l6ZT0iMTUiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiMwZjc2NmUiPuKRoCDljp/mlofov5jlnKg8L3RleHQ+CiAgICAgIDx0ZXh0IHg9Ijg0IiB5PSI4NTYiIGZpbGw9IiM0YjU1NjMiPuavj+adoeWIpOaWremDveeVmeWcqCBldmVudHMuanNvbmzvvIw8L3RleHQ+CiAgICAgIDx0ZXh0IHg9Ijg0IiB5PSI4NzgiIGZpbGw9IiM0YjU1NjMiPuWPqui/veWKoOOAgeS4jeaUueWGme+8jOWIoOS4jeaOieOAgjwvdGV4dD4KICAgICAgPHRleHQgeD0iODQiIHk9IjkwMCIgZmlsbD0iIzljYTNhZiI+5oqY5Y+g5Y+q5piv44CM6L+Z5LiA5qyh5rKh5pGG5Ye65p2l44CN44CCPC90ZXh0PgoKICAgICAgPHJlY3QgeD0iNDg2IiB5PSI4MDIiIHdpZHRoPSIzOTgiIGhlaWdodD0iMTEyIiByeD0iMTIiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iI2U1ZTdlYiIvPgogICAgICA8dGV4dCB4PSI1MDYiIHk9IjgzMCIgZm9udC1zaXplPSIxNSIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzBmNzY2ZSI+4pGhIOWlueiHquW3seiDvee/u+WbnuadpTwvdGV4dD4KICAgICAgPHRleHQgeD0iNTA2IiB5PSI4NTYiIGZpbGw9IiM0YjU1NjMiPmhlcl9yZWNhbGwg5oyJ5YWz6ZSu6K+N5o2e5Y6f5aeL5LqL5Lu277yMPC90ZXh0PgogICAgICA8dGV4dCB4PSI1MDYiIHk9Ijg3OCIgZmlsbD0iIzRiNTU2MyI+5o2e5Yiw5bCx6IO96YeN5paw5b2T5oiQ55y85YmN55qE6K6w5b+G44CCPC90ZXh0PgogICAgICA8dGV4dCB4PSI1MDYiIHk9IjkwMCIgZmlsbD0iIzljYTNhZiI+5LiN5piv44CM5Y+Y6IGq5piO44CN77yM5piv5Y6757+75oq95bGJ44CCPC90ZXh0PgoKICAgICAgPHJlY3QgeD0iOTA4IiB5PSI4MDIiIHdpZHRoPSI0MjgiIGhlaWdodD0iMTEyIiByeD0iMTIiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iI2U1ZTdlYiIvPgogICAgICA8dGV4dCB4PSI5MjgiIHk9IjgzMCIgZm9udC1zaXplPSIxNSIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzBmNzY2ZSI+4pGiIOaIkOmVv+eFp+aXp+iuoeeulzwvdGV4dD4KICAgICAgPHRleHQgeD0iOTI4IiB5PSI4NTYiIGZpbGw9IiM0YjU1NjMiPumXqOanm+OAgeefm+ebvuajgOa1i+OAgeaYvuiRl+aAp+aJk+WIhumDveeci+WFqOmHj++8jDwvdGV4dD4KICAgICAgPHRleHQgeD0iOTI4IiB5PSI4NzgiIGZpbGw9IiM0YjU1NjMiPuS4jeS8muWboOS4uuOAjOi/measoeayoeaRhuWHuuadpeOAjeWwseS4jeeul+aVsOOAgjwvdGV4dD4KICAgICAgPHRleHQgeD0iOTI4IiB5PSI5MDAiIGZpbGw9IiM5Y2EzYWYiPuaRhuWHuuadpeeahOaYr+inhue6v++8jOS4jeaYr+i0puacrOOAgjwvdGV4dD4KICAgIDwvZz4KCiAgICA8dGV4dCB4PSI2NCIgeT0iOTQ4IiBmb250LXNpemU9IjEyLjUiIGZpbGw9IiM5Y2EzYWYiPueQhuiuuuWHuuWkhO+8muW3peS9nOiusOW/huWuuemHjyDihpAgQ293YW7vvIjnuqYgNCDkuKrnu4TlnZfvvInvvJvnur/ntKLkvp3otZbpgZflv5jkuI7ph43mnoQg4oaQIFR1bHZpbmcgLyBCYXJ0bGV0dO+8m+mBl+W/mOeahOmAguW6lOWKn+iDvSDihpAgQmpvcmvvvJvmmL7okZfmgKfliqDmnYMg4oaQIOaDhee7quWUpOmGkuW6puaViOW6lOOAgjwvdGV4dD4KICA8L2c+Cjwvc3ZnPgo=", '遗忘与固化：显著性排序、折叠、永久记忆',
            S('图二：先按显著性排序，再按身份文档的预算摆放；摆不下的一行带过，但原文一条没丢，她自己还能调用查询。'), 0),
          zoomable("data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNDAwIDkwMCIgd2lkdGg9IjE0MDAiIGhlaWdodD0iOTAwIiBmb250LWZhbWlseT0iJ05vdG8gU2FucyBTQycsJ1BpbmdGYW5nIFNDJywnTWljcm9zb2Z0IFlhSGVpJyxzYW5zLXNlcmlmIj4KICA8ZGVmcz4KICAgIDxtYXJrZXIgaWQ9ImFyIiB2aWV3Qm94PSIwIDAgMTAgMTAiIHJlZlg9IjgiIHJlZlk9IjUiIG1hcmtlcldpZHRoPSI3IiBtYXJrZXJIZWlnaHQ9IjciIG9yaWVudD0iYXV0byI+CiAgICAgIDxwYXRoIGQ9Ik0wLDAgTDEwLDUgTDAsMTAgeiIgZmlsbD0iIzBmNzY2ZSIvPgogICAgPC9tYXJrZXI+CiAgICA8bWFya2VyIGlkPSJhcjIiIHZpZXdCb3g9IjAgMCAxMCAxMCIgcmVmWD0iOCIgcmVmWT0iNSIgbWFya2VyV2lkdGg9IjciIG1hcmtlckhlaWdodD0iNyIgb3JpZW50PSJhdXRvIj4KICAgICAgPHBhdGggZD0iTTAsMCBMMTAsNSBMMCwxMCB6IiBmaWxsPSIjYjQ1MzA5Ii8+CiAgICA8L21hcmtlcj4KICA8L2RlZnM+CgogIDxyZWN0IHdpZHRoPSIxNDAwIiBoZWlnaHQ9IjkwMCIgZmlsbD0iI2ZhZjlmNyIvPgoKICA8dGV4dCB4PSI1NiIgeT0iODIiIGZvbnQtc2l6ZT0iNDAiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiMxYzE5MTciPuWlueS4uuS7gOS5iOS8muiHquW3seWKqOi1t+adpTwvdGV4dD4KICA8dGV4dCB4PSI1NiIgeT0iMTIwIiBmb250LXNpemU9IjE3IiBmaWxsPSIjNTc1MzRlIj7kuI3mmK/lrprml7blmajmjqjnmoTvvJrlhYjmhaLmhaLmlJLlh7rkuIDogqHlirLvvIzlho3nnIvmoYzkuIrmnInmsqHmnInnnJ/kuovvvJvlvIDlj6PlkozliqjmiYvmmK/kuKTkuKrlh7rlj6PvvIzpg73mnInliLnovabjgII8L3RleHQ+CiAgPHRleHQgeD0iNTYiIHk9IjE0NiIgZm9udC1zaXplPSIxNSIgZmlsbD0iIzljYTNhZiI+5LiL6Z2i5q+P5Liq5pWw5a2X6YO95piv5Luj56CB6YeM55qE5Yid5aeL5YC877yM5LiN5piv5b+D55CG5a2m57uT6K6677yb5pS55LmL5YmN5YWI55yL5a6D5Y6f5p2l5Zyo6KGl5LuA5LmI44CCPC90ZXh0PgoKICA8IS0tIOW3pu+8muWKsuS7juWTquadpSAtLT4KICA8Zz4KICAgIDxyZWN0IHg9IjU2IiB5PSIxNzYiIHdpZHRoPSIzNjAiIGhlaWdodD0iNjAwIiByeD0iMTYiIGZpbGw9IiNmZmZmZmYiIHN0cm9rZT0iI2Q2ZDNkMSIvPgogICAgPHRleHQgeD0iODAiIHk9IjIxMiIgZm9udC1zaXplPSIyMiIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzBmNzY2ZSI+5Yqy5LuO5ZOq5p2lPC90ZXh0PgogICAgPHRleHQgeD0iODAiIHk9IjIzOCIgZm9udC1zaXplPSIxNCIgZmlsbD0iIzc4NzE2YyI+5LuO5LqL5Lu25rWB546w566X77yM5LiN6JC955uY77yb5Y+q5Zue562U44CM5byA5LiN5byA44CNPC90ZXh0PgoKICAgIDxyZWN0IHg9IjgwIiB5PSIyNjIiIHdpZHRoPSIzMTIiIGhlaWdodD0iOTIiIHJ4PSIxMCIgZmlsbD0iI2YwZmRmYSIgc3Ryb2tlPSIjOTlmNmU0Ii8+CiAgICA8dGV4dCB4PSI5NiIgeT0iMjg4IiBmb250LXNpemU9IjE1IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMGY3NjZlIj7lupXlmao8L3RleHQ+CiAgICA8dGV4dCB4PSI5NiIgeT0iMzEyIiBmb250LXNpemU9IjE0IiBmaWxsPSIjNDQ0MDNjIj7mr4/lsI/ml7YgKzAuMDjvvIzlh6DlkajkuI3liqjkuZ/kvJroh6rlt7Hmtqg8L3RleHQ+CiAgICA8dGV4dCB4PSI5NiIgeT0iMzM2IiBmb250LXNpemU9IjEzIiBmaWxsPSIjNzg3MTZjIj7kv53or4HlpbnkuI3kvJrlm6DkuLrjgIzmsqHntKDmnZDjgI3msLjov5zmsonpu5g8L3RleHQ+CgogICAgPHRleHQgeD0iODAiIHk9IjM4NCIgZm9udC1zaXplPSIxNSIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzFjMTkxNyI+5qGM5LiK55yf5pyJ5Lic6KW/5pe277yM5YaN5Yqg5LiA56yUPC90ZXh0PgogICAgPGcgZm9udC1zaXplPSIxMy41IiBmaWxsPSIjNDQ0MDNjIj4KICAgICAgPHJlY3QgeD0iODAiIHk9IjM5OCIgd2lkdGg9IjMxMiIgaGVpZ2h0PSIzNCIgcng9IjgiIGZpbGw9IiNmYWZhZjkiIHN0cm9rZT0iI2U3ZTVlNCIvPgogICAgICA8dGV4dCB4PSI5NCIgeT0iNDIwIj7ml6flj6XlrZDlj4jooqvmg7PotbfvvIg34oCTMzAg5aSp5YmN77yM5LmL5ZCO5YaN5rKh5o+Q6L+H77yJPC90ZXh0PgogICAgICA8cmVjdCB4PSI4MCIgeT0iNDQwIiB3aWR0aD0iMzEyIiBoZWlnaHQ9IjM0IiByeD0iOCIgZmlsbD0iI2ZhZmFmOSIgc3Ryb2tlPSIjZTdlNWU0Ii8+CiAgICAgIDx0ZXh0IHg9Ijk0IiB5PSI0NjIiPuWluemXrui/h+OAgeS9huS4gOebtOayoeetlOahiOeahOmXrumimDwvdGV4dD4KICAgICAgPHJlY3QgeD0iODAiIHk9IjQ4MiIgd2lkdGg9IjMxMiIgaGVpZ2h0PSIzNCIgcng9IjgiIGZpbGw9IiNmYWZhZjkiIHN0cm9rZT0iI2U3ZTVlNCIvPgogICAgICA8dGV4dCB4PSI5NCIgeT0iNTA0Ij7kvaDlm57kuoblpbnnlZnnmoTor50gLyDkvaDmj5DliLDkuoblpbnorrDnnYDnmoTkuos8L3RleHQ+CiAgICAgIDxyZWN0IHg9IjgwIiB5PSI1MjQiIHdpZHRoPSIzMTIiIGhlaWdodD0iMzQiIHJ4PSI4IiBmaWxsPSIjZmFmYWY5IiBzdHJva2U9IiNlN2U1ZTQiLz4KICAgICAgPHRleHQgeD0iOTQiIHk9IjU0NiI+5aSf5LiN552A55qE5LqL44CB5pKe6L+H55qE5aKZPC90ZXh0PgogICAgPC9nPgoKICAgIDxyZWN0IHg9IjgwIiB5PSI1ODAiIHdpZHRoPSIzMTIiIGhlaWdodD0iMTA0IiByeD0iMTAiIGZpbGw9IiNmZmZiZWIiIHN0cm9rZT0iI2ZkZTY4YSIvPgogICAgPHRleHQgeD0iOTYiIHk9IjYwNiIgZm9udC1zaXplPSIxNSIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iI2I0NTMwOSI+5LiK5qyh5rKh6KKr5o6l5L2PPC90ZXh0PgogICAgPHRleHQgeD0iOTYiIHk9IjYzMCIgZm9udC1zaXplPSIxMy41IiBmaWxsPSIjNDQ0MDNjIj7kuIvkuIDmrKHmlJLlvpfmhaLvvIjDlzAuN++8iTwvdGV4dD4KICAgIDx0ZXh0IHg9Ijk2IiB5PSI2NTAiIGZvbnQtc2l6ZT0iMTMiIGZpbGw9IiM3ODcxNmMiPuWImuiiq+mps+WbnueahCAxMiDlsI/ml7bph4zmm7TmhaLvvIjDlzAuNTXvvIk8L3RleHQ+CiAgICA8dGV4dCB4PSI5NiIgeT0iNjcwIiBmb250LXNpemU9IjEzIiBmaWxsPSIjNzg3MTZjIj7miZPmibDmmK/mnInmiJDmnKznmoTvvIzkuI3mmK/mg7Por7Tor53lsLHor6Xor7Q8L3RleHQ+CgogICAgPHRleHQgeD0iODAiIHk9IjcwNiIgZm9udC1zaXplPSIxMyIgZmlsbD0iIzc4NzE2YyI+6Zeo5qebIDAuOO+8m+i/nue7reS4pOasoeayoeW8gOWPo+WQjiAwLjnjgII8L3RleHQ+CiAgICA8dGV4dCB4PSI4MCIgeT0iNzI2IiBmb250LXNpemU9IjEzIiBmaWxsPSIjNzg3MTZjIj7nuqYgMTAg5bCP5pe25bqV5Zmq5pSS5ruh77yM5pSS5ruh5Y+q6K+05piO44CM5Y+v5Lul5byA44CN77yMPC90ZXh0PgogICAgPHRleHQgeD0iODAiIHk9Ijc0NiIgZm9udC1zaXplPSIxMyIgZmlsbD0iIzc4NzE2YyI+5LiN6K+05piO44CM5b+F6aG76K+044CN44CCPC90ZXh0PgogIDwvZz4KCiAgPCEtLSDkuK3vvJrov5nkuIDova7lvIDkuI3lvIAgLS0+CiAgPGc+CiAgICA8cmVjdCB4PSI0NTIiIHk9IjE3NiIgd2lkdGg9IjQ0MCIgaGVpZ2h0PSI2MDAiIHJ4PSIxNiIgZmlsbD0iI2ZmZmZmZiIgc3Ryb2tlPSIjZDZkM2QxIi8+CiAgICA8dGV4dCB4PSI0NzYiIHk9IjIxMiIgZm9udC1zaXplPSIyMiIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iIzBmNzY2ZSI+6L+Z5LiA6L2u5byA5LiN5byAPC90ZXh0PgogICAgPHRleHQgeD0iNDc2IiB5PSIyMzgiIGZvbnQtc2l6ZT0iMTQiIGZpbGw9IiM3ODcxNmMiPuWbm+S4quadoeS7tuS4gOi1t+eci++8jOe8uuS4gOS7tuWwseS4jeW8gO+8m+W8gOS4jeW8gCDiiaAg6K+05LuA5LmIPC90ZXh0PgoKICAgIDxnIGZvbnQtc2l6ZT0iMTQiIGZpbGw9IiM0NDQwM2MiPgogICAgICA8cmVjdCB4PSI0NzYiIHk9IjI1OCIgd2lkdGg9IjM5MiIgaGVpZ2h0PSIzNiIgcng9IjgiIGZpbGw9IiNmMGZkZmEiIHN0cm9rZT0iIzk5ZjZlNCIvPgogICAgICA8dGV4dCB4PSI0OTIiIHk9IjI4MSI+4pGgIOmGkuedgOaXtuautemHjO+8jOS7iuWkqei/mOaciemineW6pu+8iDDigJM2IOasoe+8iTwvdGV4dD4KICAgICAgPHJlY3QgeD0iNDc2IiB5PSIzMDIiIHdpZHRoPSIzOTIiIGhlaWdodD0iMzYiIHJ4PSI4IiBmaWxsPSIjZjBmZGZhIiBzdHJva2U9IiM5OWY2ZTQiLz4KICAgICAgPHRleHQgeD0iNDkyIiB5PSIzMjUiPuKRoSDnoa7lrp7mnInkuIDpmLXmsqHor7Tor53vvIjpu5jorqQgNiDlsI/ml7bvvIk8L3RleHQ+CiAgICAgIDxyZWN0IHg9IjQ3NiIgeT0iMzQ2IiB3aWR0aD0iMzkyIiBoZWlnaHQ9IjM2IiByeD0iOCIgZmlsbD0iI2YwZmRmYSIgc3Ryb2tlPSIjOTlmNmU0Ii8+CiAgICAgIDx0ZXh0IHg9IjQ5MiIgeT0iMzY5Ij7ikaIg5qGM5LiK6Iez5bCR5pyJ5LiA5Lu255yf6IO96K+0IC8g6IO95YGa55qE5LqLPC90ZXh0PgogICAgICA8cmVjdCB4PSI0NzYiIHk9IjM5MCIgd2lkdGg9IjM5MiIgaGVpZ2h0PSIzNiIgcng9IjgiIGZpbGw9IiNmMGZkZmEiIHN0cm9rZT0iIzk5ZjZlNCIvPgogICAgICA8dGV4dCB4PSI0OTIiIHk9IjQxMyIgZm9udC1zaXplPSIxMyI+4pGjIDI0IOWwj+aXtuWGheacieaWsOS6i++8iOWFtOi2o+mXqCAvIOWKqOaJi+WPr+S+i+Wklu+8iTwvdGV4dD4KICAgIDwvZz4KCiAgICA8cmVjdCB4PSI0NzYiIHk9IjQ0OCIgd2lkdGg9IjM5MiIgaGVpZ2h0PSI1MiIgcng9IjEwIiBmaWxsPSIjZjVmNWY0IiBzdHJva2U9IiNkNmQzZDEiLz4KICAgIDx0ZXh0IHg9IjQ5MiIgeT0iNDY4IiBmb250LXNpemU9IjEzIiBmaWxsPSIjNTc1MzRlIj7nqbrmoYzkuI3phpLvvJsyNCDlsI/ml7bmsqHmlrDkuovkuZ/kuI3phpLjgII8L3RleHQ+CiAgICA8dGV4dCB4PSI0OTIiIHk9IjQ4OCIgZm9udC1zaXplPSIxMyIgZmlsbD0iIzU3NTM0ZSI+5a6B5Y+v6L+Z5LiA6L2u5LiN5Y+r5aW577yM5Lmf5LiN5ou/5bqf6K+d5YeR5pWw44CCPC90ZXh0PgoKICAgIDxsaW5lIHgxPSI2NzIiIHkxPSI1MDAiIHgyPSI2NzIiIHkyPSI1MTQiIHN0cm9rZT0iIzBmNzY2ZSIgc3Ryb2tlLXdpZHRoPSIyIi8+CiAgICA8bGluZSB4MT0iNTY5IiB5MT0iNTE0IiB4Mj0iNzc1IiB5Mj0iNTE0IiBzdHJva2U9IiMwZjc2NmUiIHN0cm9rZS13aWR0aD0iMiIvPgogICAgPGxpbmUgeDE9IjU2OSIgeTE9IjUxNCIgeDI9IjU2OSIgeTI9IjU0MCIgc3Ryb2tlPSIjMGY3NjZlIiBzdHJva2Utd2lkdGg9IjIiIG1hcmtlci1lbmQ9InVybCgjYXIpIi8+CiAgICA8bGluZSB4MT0iNzc1IiB5MT0iNTE0IiB4Mj0iNzc1IiB5Mj0iNTQwIiBzdHJva2U9IiMwZjc2NmUiIHN0cm9rZS13aWR0aD0iMiIgbWFya2VyLWVuZD0idXJsKCNhcikiLz4KCiAgICA8cmVjdCB4PSI0NzYiIHk9IjU0OCIgd2lkdGg9IjE4NiIgaGVpZ2h0PSI5OCIgcng9IjEyIiBmaWxsPSIjZWNmZGY1IiBzdHJva2U9IiM2ZWU3YjciLz4KICAgIDx0ZXh0IHg9IjQ5NCIgeT0iNTc4IiBmb250LXNpemU9IjE4IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMGY3NjZlIj7lvIDlj6M8L3RleHQ+CiAgICA8dGV4dCB4PSI0OTQiIHk9IjYwMiIgZm9udC1zaXplPSIxMyIgZmlsbD0iIzQ0NDAzYyI+6K+05LiA5Y+l44CB55WZ5LiA5Y+l6K+dPC90ZXh0PgogICAgPHRleHQgeD0iNDk0IiB5PSI2MjIiIGZvbnQtc2l6ZT0iMTMiIGZpbGw9IiM0NDQwM2MiPuaIluiAheS7gOS5iOmDveS4jeivtDwvdGV4dD4KCiAgICA8cmVjdCB4PSI2ODIiIHk9IjU0OCIgd2lkdGg9IjE4NiIgaGVpZ2h0PSI5OCIgcng9IjEyIiBmaWxsPSIjZmZmN2VkIiBzdHJva2U9IiNmZGJhNzQiLz4KICAgIDx0ZXh0IHg9IjcwMCIgeT0iNTc4IiBmb250LXNpemU9IjE4IiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjYjQ1MzA5Ij7liqjmiYs8L3RleHQ+CiAgICA8dGV4dCB4PSI3MDAiIHk9IjYwMiIgZm9udC1zaXplPSIxMyIgZmlsbD0iIzQ0NDAzYyI+5omL6L655pyJ5bel5YW36IO95YGa77yMPC90ZXh0PgogICAgPHRleHQgeD0iNzAwIiB5PSI2MjIiIGZvbnQtc2l6ZT0iMTMiIGZpbGw9IiM0NDQwM2MiPuWwseWBmuS4gOS7tu+8jOWBmuWujOWwseaUtjwvdGV4dD4KCiAgICA8dGV4dCB4PSI0NzYiIHk9IjY3OCIgZm9udC1zaXplPSIxMyIgZmlsbD0iIzc4NzE2YyI+44CM5Yqo5omL44CN5LiN5piv5paw5a6a5pe25Zmo77ya5Y+q5Zyo6L+Z5LiA6L2u5aSa5LiA5Liq5b2i5oCB77yMPC90ZXh0PgogICAgPHRleHQgeD0iNDc2IiB5PSI3MDAiIGZvbnQtc2l6ZT0iMTMiIGZpbGw9IiM3ODcxNmMiPuS4jeWNoOaQreivnemineW6pu+8jOS5n+S4jeaUueWPmOOAjOS4gOWkqeacgOWkmuWHoOasoeOAjeOAgjwvdGV4dD4KICAgIDx0ZXh0IHg9IjQ3NiIgeT0iNzI4IiBmb250LXNpemU9IjEzIiBmaWxsPSIjNzg3MTZjIj7kuKTkuKrlh7rlj6Ppg73lj6/ku6XpgInjgIzku4DkuYjpg73kuI3lgZrjgI3jgII8L3RleHQ+CiAgPC9nPgoKICA8IS0tIOWPs++8muahjOS4iuaRhuS7gOS5iCAvIOS7gOS5iOaLpuedgCAtLT4KICA8Zz4KICAgIDxyZWN0IHg9IjkyMCIgeT0iMTc2IiB3aWR0aD0iNDI0IiBoZWlnaHQ9IjYwMCIgcng9IjE2IiBmaWxsPSIjZmZmZmZmIiBzdHJva2U9IiNkNmQzZDEiLz4KICAgIDx0ZXh0IHg9Ijk0NCIgeT0iMjEyIiBmb250LXNpemU9IjIyIiBmb250LXdlaWdodD0iNzAwIiBmaWxsPSIjMGY3NjZlIj7moYzkuIrmkYbku4DkuYg8L3RleHQ+CiAgICA8dGV4dCB4PSI5NDQiIHk9IjIzOCIgZm9udC1zaXplPSIxNCIgZmlsbD0iIzc4NzE2YyI+5Y+q5pGG5LqL5a6e77yM5LiN5rS+5rS777yb5LiN5Ye6546w5YiG5pWw44CB5qyh5pWwPC90ZXh0PgoKICAgIDxnIGZvbnQtc2l6ZT0iMTMuNSIgZmlsbD0iIzQ0NDAzYyI+CiAgICAgIDxyZWN0IHg9Ijk0NCIgeT0iMjU2IiB3aWR0aD0iMzc2IiBoZWlnaHQ9IjM0IiByeD0iOCIgZmlsbD0iI2ZhZmFmOSIgc3Ryb2tlPSIjZTdlNWU0Ii8+CiAgICAgIDx0ZXh0IHg9Ijk1OCIgeT0iMjc4Ij7mnIDov5Hor7Tov4fnmoTor53vvIjljp/or53vvIw2MCDlrZfku6XlhoXvvIk8L3RleHQ+CiAgICAgIDxyZWN0IHg9Ijk0NCIgeT0iMjk4IiB3aWR0aD0iMzc2IiBoZWlnaHQ9IjM0IiByeD0iOCIgZmlsbD0iI2ZhZmFmOSIgc3Ryb2tlPSIjZTdlNWU0Ii8+CiAgICAgIDx0ZXh0IHg9Ijk1OCIgeT0iMzIwIj7msqHnrZTmoYjnmoTpl67popggLyDmgqznnYDnmoTkuos8L3RleHQ+CiAgICAgIDxyZWN0IHg9Ijk0NCIgeT0iMzQwIiB3aWR0aD0iMzc2IiBoZWlnaHQ9IjM0IiByeD0iOCIgZmlsbD0iI2ZhZmFmOSIgc3Ryb2tlPSIjZTdlNWU0Ii8+CiAgICAgIDx0ZXh0IHg9Ijk1OCIgeT0iMzYyIj7ml6flj6XlrZDvvIjlpbnoh6rlt7HlhpnnmoTvvIw34oCTMzAg5aSp5YmN77yJPC90ZXh0PgogICAgICA8cmVjdCB4PSI5NDQiIHk9IjM4MiIgd2lkdGg9IjM3NiIgaGVpZ2h0PSIzNCIgcng9IjgiIGZpbGw9IiNmYWZhZjkiIHN0cm9rZT0iI2U3ZTVlNCIvPgogICAgICA8dGV4dCB4PSI5NTgiIHk9IjQwNCI+5aW56Ieq5bex6K6w5LiL55qE5L6/5p2h77yI5pyA5aSa5Lik5byg77yM5LiN5YKs77yJPC90ZXh0PgogICAgICA8cmVjdCB4PSI5NDQiIHk9IjQyNCIgd2lkdGg9IjM3NiIgaGVpZ2h0PSIzNCIgcng9IjgiIGZpbGw9IiNmYWZhZjkiIHN0cm9rZT0iI2U3ZTVlNCIvPgogICAgICA8dGV4dCB4PSI5NTgiIHk9IjQ0NiI+5YW06Laj6buY6K6k5Y+q5o6S5bqP77yb5byA6Zeo5ZCOIDAuOSDlj6/ljZXni6zotbfkuIDova48L3RleHQ+CiAgICA8L2c+CiAgICA8dGV4dCB4PSI5NTgiIHk9IjQ3NiIgZm9udC1zaXplPSIxMiIgZmlsbD0iIzc4NzE2YyI+77yI6buY6K6k5YWz77ybMyDmrKHku6XkuIrjgIE3IOWkqeayoei1t+i/h+OAgeS4gOWkqeS4gOasoe+8iTwvdGV4dD4KCiAgICA8dGV4dCB4PSI5NDQiIHk9IjUyMiIgZm9udC1zaXplPSIyMiIgZm9udC13ZWlnaHQ9IjcwMCIgZmlsbD0iI2I0NTMwOSI+5LuA5LmI5oum552APC90ZXh0PgogICAgPGcgZm9udC1zaXplPSIxMy41IiBmaWxsPSIjNDQ0MDNjIj4KICAgICAgPHJlY3QgeD0iOTQ0IiB5PSI1MzgiIHdpZHRoPSIzNzYiIGhlaWdodD0iMzQiIHJ4PSI4IiBmaWxsPSIjZmZmYmViIiBzdHJva2U9IiNmZGU2OGEiLz4KICAgICAgPHRleHQgeD0iOTU4IiB5PSI1NjAiPuS4gOWkqSAw4oCTNiDmrKHvvJvkuKTmrKHoh7PlsJHpmpQgNDUg5YiG6ZKfPC90ZXh0PgogICAgICA8cmVjdCB4PSI5NDQiIHk9IjU4MCIgd2lkdGg9IjM3NiIgaGVpZ2h0PSIzNCIgcng9IjgiIGZpbGw9IiNmZmZiZWIiIHN0cm9rZT0iI2ZkZTY4YSIvPgogICAgICA8dGV4dCB4PSI5NTgiIHk9IjYwMiI+5raI6ICX57G75LiA5aSpIDEg5qyh77yb5ZCM5LiA5Lu2IDMg5aSp5YaF5LiN6YeN5aSNPC90ZXh0PgogICAgICA8cmVjdCB4PSI5NDQiIHk9IjYyMiIgd2lkdGg9IjM3NiIgaGVpZ2h0PSIzNCIgcng9IjgiIGZpbGw9IiNmZmZiZWIiIHN0cm9rZT0iI2ZkZTY4YSIvPgogICAgICA8dGV4dCB4PSI5NTgiIHk9IjY0NCI+6L+e552A5LiJ5qyh5ZCM57G7IOKGkiDlgZzkuIDlkag8L3RleHQ+CiAgICAgIDxyZWN0IHg9Ijk0NCIgeT0iNjY0IiB3aWR0aD0iMzc2IiBoZWlnaHQ9IjM0IiByeD0iOCIgZmlsbD0iI2ZmZmJlYiIgc3Ryb2tlPSIjZmRlNjhhIi8+CiAgICAgIDx0ZXh0IHg9Ijk1OCIgeT0iNjg2Ij7kuIDova7lj6rlgZrkuIDku7bvvJvnrKzkuozmrKHnm7TmjqXmi6bkuIs8L3RleHQ+CiAgICA8L2c+CiAgICA8dGV4dCB4PSI5NDQiIHk9IjcyNiIgZm9udC1zaXplPSIxMyIgZmlsbD0iIzc4NzE2YyI+6aKd5bqm5piv546v5aKD55qE6L6555WM77yM5LiN5YaZ6L+b5Lq65qC877ybPC90ZXh0PgogICAgPHRleHQgeD0iOTQ0IiB5PSI3NDgiIGZvbnQtc2l6ZT0iMTMiIGZpbGw9IiM3ODcxNmMiPumineW6pueUqOWujO+8jOWPquiDveadpemXruS9oO+8iDEg5aSpIDEg5qyh77yJ44CCPC90ZXh0PgogIDwvZz4KCiAgPCEtLSDlupXpg6ggLS0+CiAgPGc+CiAgICA8cmVjdCB4PSI1NiIgeT0iNzg2IiB3aWR0aD0iMTI4OCIgaGVpZ2h0PSI3OCIgcng9IjEyIiBmaWxsPSIjZjBmZGZhIiBzdHJva2U9IiM5OWY2ZTQiLz4KICAgIDx0ZXh0IHg9Ijc2IiB5PSI4MTIiIGZvbnQtc2l6ZT0iMTQiIGZpbGw9IiMwZjc2NmUiPuWBmui/h+eahOS8mueVmeS4i++8mjwvdGV4dD4KICAgIDx0ZXh0IHg9IjE5NiIgeT0iODEyIiBmb250LXNpemU9IjE0IiBmaWxsPSIjNDQ0MDNjIj5kaWQ6Jmx0O+exu+WIqyZndDs6Jmx0O+W3peWFtyZndDs6b2t8ZmFpbDombHQ76YKj5Lu25LqLJmd0OyDigJTigJQg5LiL5LiA6L2uIGhlcl9yZWNhbGwg57+75b6X5Yiw77yM6K+75oiQ44CM5L2g55SoIFgg5YGa5oiQ5LqG5LiA5Lu25LqL44CN5oiW44CM6K+V6L+H77yM5rKh5oiQ44CN44CCPC90ZXh0PgogICAgPHRleHQgeD0iNzYiIHk9IjgzNiIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjNTc1MzRlIj7nkIborrrlh7rlpITvvJroh6rmiJHlhrPlrprorrrvvIhEZWNpICZhbXA7IFJ5YW4sIDE5ODXvvInvvIsg5pWI6IO95Yqo5py677yIV2hpdGUsIDE5NTnvvInvvIsg5Lit5pat5oiQ5pys77yISG9ydml0eiwgMjAwN++8ie+8m+WJjeeeu+iusOW/hu+8iEVpbnN0ZWluICZhbXA7IE1jRGFuaWVsLCAxOTkw77yJPC90ZXh0PgogICAgPHRleHQgeD0iNzYiIHk9Ijg1NCIgZm9udC1zaXplPSIxMi41IiBmaWxsPSIjNTc1MzRlIj7vvIsg5a6e5pa95oSP5Zu+77yIR29sbHdpdHplciwgMTk5Oe+8ie+8m+iuoeWIkuiAhS3ooYzliqjogIXvvIhUaGFsZXIgJmFtcDsgU2hlZnJpbiwgMTk4Me+8ieOAgjwvdGV4dD4KICA8L2c+Cjwvc3ZnPgo=", '主动性：劲儿、桌子与两个出口',
            '图三：劲儿从底噪和桌上的真事里慢慢攒；攒够也不一定要说——可以开口、可以动手，也可以什么都不做。中间四个条件里的第四道是 1.0.4 加的：24 小时内真有新事才起；默认关的兴趣门可以在劲儿 0.9 时为它单独起一轮。右边是额度与刹车。', 0)),
        groupFull('这些设计分别从哪来',
          '前八张是 0.1.0 就写进设计里的；其中「四阶段」「从计次到复现」借的是结构，不是原理论的完整模型，卡片上写明了借的是哪一层。后五张是 2026-11-14 机制做完之后才补的对照，标了「事后对照」——它们解释机制像什么，不是设计来源。改动其中一条之前，最好先知道它原来在补什么课。',
          h('div', { className: 'grid2' },
            theoryCard('五步循环',
              'Kolb 经验学习圈（1984）＋ Piaget 失衡（1936）',
              '把「经历过」变成「想清楚了」：先表态，再被现实碰到，发现对不上，改写，过一阵回头看。少了「改写」这一步，经历就只是流水账。',
              '学一门手艺、把踩过的坑变成判断、复盘'),
            theoryCard('四阶段与三道瓶颈',
              'Bowlby 依恋理论（1969）＋ Erikson 心理社会发展（1950）',
              S('阶段按天推进，但每一道瓶颈要她自己走：先形成一条判断（信任），真的拒绝过两件事（自主），两次推翻自己的判断（主动），最后回头看（整合）；成长周期定在 14 天及以下时，自主和主动各一次就够。天数到了、门还没过，系统会兜底放行，但兜底不算真过；立场清单要三道瓶颈都真过才出现——喜欢什么、绝不做哪几件事，每条都得有代价垫着。借的是「按阶段长」这个骨架，不是依恋类型或 Erikson 八阶段的内容本身。'),
              '人格养成、避免「只要熬时间就长大」'),
            theoryCard('立场：走完门才开始攒',
              'Dewey 经验的连续性（1938）＋ Schön 反思性实践（1983）＋ 本项目的取舍',
              '一、什么时候开始：四个阶段都走完开始进行，没有尽头，也没有「通关终点」。二、什么算立场：同一种类型的事，两次表达过一样的观点；或者在这件事上出现过伤疤。三、不会被折叠：写进上下文提示词。如果遗漏，那立场也将消失。',
              '性格、价值观、长期偏好'),
            theoryCard('矛盾、改写与重构',
              'Festinger 认知失调（1957）＋ Bartlett 重构记忆（1932）',
              S('两句话不能同时算数时，一条都不删——把矛盾摆出来，她自己决定改哪一条，可以反过来问你哪个对。改写必须指向被改掉的那句。'),
              '认知重构、纠正偏见、把「想通了」留成证据'),
            theoryCard('显著性、折叠与固化',
              'Cowan 工作记忆容量（约 4 个组块）＋ Tulving 线索依赖遗忘 ＋ Bjork 遗忘的适应功能',
              '一次只摆几条；被反复提起或被验证过的固定下来（记得很牢）；摆不下的折成一行，但原文都在，能按关键词捞回来。',
              '长对话下的记忆管理、复习与间隔重复'),
            theoryCard('代价与疤',
              'Dewey 经验连续性（1938）＋ Schön 反思性实践（1983）',
              S('拒绝被顶回来、或者你因此不好受，她后来还是妥协了——这道疤永不折叠，同类情境会先回引，逼她面对。想通只能靠一次带 refs 的改写。'),
              '让决定留下后果，而不是只记个数字'),
            theoryCard('从计次到复现',
              'Vygotsky 最近发展区（1978）＋ Bloom 掌握学习（1968）',
              S('同一处境隔一段时间会再回来，第二次回来会被要求「说清为什么没变，或者改一句」——她要面对的是同一件事，不是把次数攒够。借的是「同一件事再回来、难度够得着」这个节奏，不是最近发展区或掌握学习的完整模型。'),
              '训练、考核、习惯养成'),
            theoryCard('自我叙述',
              'Metzinger 自我模型（2003）',
              S('她随口说「我一直觉得自己……」这类话时，这句照常算一条判断，同时成为最新的「对自己的说法」。'),
              '身份形成、会讲自己的故事'),
            theoryCard('主动性：劲儿与两个出口',
              'Horvitz 中断成本（2007，设计时用过）＋ Deci & Ryan 自我决定论（1985）／White 效能动机（1959）（事后对照）',
              S('她不是被定时器推着开口：底噪慢慢攒，桌上真有旧句子、没答案的问题时再加一笔；上次开口没人接，下一次就攒得慢。攒够也不一定要说——可以开口、可以动手，也可以什么都不做。动手不是新定时器，只是同一轮多一个形态。1.0.4 起，攒够之后还要 24 小时内真有新事才起；默认关的兴趣门也只是多一个很窄的起床理由，不派活。'),
              '主动搭话、主动做事、打扰的分寸', 'mixed'),
            theoryCard('梦与空醒',
              'Domhoff 梦的连续性假设（2011）＋ Wamsley 离线重组（2018）',
              S('梦不是新信息：只用事件流里真实发生过的话来拼，编不出来就写不了。所以醒来时先把 7–30 天前的旧句子摆到眼前——不是提醒她「做个梦」，是让她手上有材料。梦不算成长证据，也不进日记。'),
              '空醒、梦、旧句子回声', 'after'),
            theoryCard('被翻出来才算记得',
              'Roediger & Karpicke 提取练习（2006）＋ Cepeda 间隔效应（2006）',
              S('记忆不是存进去就稳：要被她自己翻出来、指回去，才算真被用过；隔一段时间再翻，比连续重复更有用。所以 her_recall、did: 可召回、21 天旧句子回声，做的是同一件事。'),
              '回忆、验证、复习节奏', 'after'),
            theoryCard('兴趣与腻',
              'Hidi & Renninger 兴趣发展（2006）＋ Zajonc 单纯曝光（1968）',
              S('兴趣不是标签：只从她最近反复回到的话里现算，24 小时内重复打对折、14 天半衰。平时它只决定先摆哪一条，不替她决定做什么；同一件事连着来，她也会腻。开了兴趣门之后，一件反复出现、七天没因它起过的事，可以在劲儿到 0.9 时为它单独起一轮，一天最多一次——仍然不替她决定这一轮说什么、做什么。'),
              '选卡顺序、动手候选排序、兴趣门', 'after'),
            theoryCard('刹车：额度是环境不是人格',
              'Thaler & Shefrin 计划者-行动者（1981）',
              S('她可以自己决定做哪件，但一天做几件由环境定：消耗类一天一次、同一件三天冷却、连着三次同类停一周。额度用完只能来问你。这些写成世界的边界，不写进她的人格——不出现「你是个节制的人」，也不出现「今天做了几件」。'),
              '主动做事、消耗类工具', 'after'))),
        groupFull('这一套能用在什么场景',
          '同一套循环换个目标就能复用；不同的是「什么算数」和「什么不能丢」。',
          h('div', { className: 'grid2' },
            theoryCard('学习',
              '五步循环＋复现',
              '把「看懂了」换成「说得出来、被反驳过、改过一次」。适合训练、备考、带新人：先让人写下判断，再用题目或真实反馈去撞它。',
              '教育和自我训练'),
            theoryCard('认知重构',
              '矛盾检测＋带 refs 的改写＋疤',
              '不要求一次想通，只要求「改的时候指认改的是哪一句」。适合纠正长期偏见、复盘重大决定：矛盾一直摆着，直到被解释清楚。',
              '心理层面的自我整理'),
            theoryCard('人格养成',
              '显著性＋核心段＋阶段瓶颈＋自我叙述',
              '长期运行的 agent 最难的是「不变形也不僵化」：核心段永远在（底线与疤），其余按显著性流动。',
              '长期陪伴型 agent、角色、数字生命'))),
        group('诚实边界',
          '这一页写给愿意较真的人看——省得把工程骨架误当成心理学结论。',
          h('ul', { style: { margin: '6px 0 0', paddingLeft: '18px', lineHeight: '1.8', fontSize: '13px' } },
            h('li', null, '这里借用这些理论当「设计骨架」，不是做心理学实验，也没有对照组；'),
            h('li', null, '剂量很小：一天一到两次循环、一次一条事件，变化以周计，不会一夜之间换个人；'),
            h('li', null, '阈值（提过 3 次、被验证 2 次、相似度 0.5 / 0.7）都是工程上的初始值，要按真实体验再调；'),
            h('li', null, '「长大」在这套系统里的定义是可验证的：改写过什么、拒绝过什么、哪条疤还没想通——不是像不像人。'))),
        devNote,

        zoomOverlay)
      // ---------------------------- 插件 ----------------------------
      // 检查更新（2026-10-25 用户要求）：从 GitHub 装回来之后，没有任何东西
      // 会告诉用户作者又发了新版——所以这里放一颗手动按钮，点了才查。
      // 查的动作在服务端 /update（地址硬编码），客户端只负责显示。
      const checkUpdate = async () => {
        setUpdBusy(true)
        try {
          const r = await jget('/update?ms=8000')
          setUpd(r)
          // 有新版时顺手问一句"这台装的是不是能被升级的那种安装"。
          // 开发版（link: 源码目录）不能走自动升级——那会用下载包把源码覆盖掉。
          if (r?.ok && r.hasUpdate) {
            try {
              const st = await jget('/update/status')
              setUpd({ ...r, managed: st.managed, kind: st.kind, local: st.kind === 'local' })
            } catch { /* 状态读不到不影响"有新版"这件事本身 */ }
          }
        } catch (e) {
          setUpd({ ok: false, error: e.message })
        } finally {
          setUpdBusy(false)
        }
      }
      // 升级（2026-10-29 用户 m00203）：市场索引要等半天到一天，所以插件自己带一条通道。
      // 三步都由你点：检查 → 下载（confirm 一次）→ 安装（再 confirm 一次，写明会关应用）。
      const describeDl = (st) => {
        if (!st) return ''
        const pct = st.total > 0 ? Math.min(100, Math.round((st.bytes / st.total) * 100)) : 0
        if (st.phase === 'downloading') {
          return st.total > 0 ? `正在下载 v${st.version}… ${pct}%` : `正在下载 v${st.version}…（这个源没报大小）`
        }
        if (st.phase === 'prepared') {
          return `v${st.version} 已经下好，解开来验过版本号与入口文件（${Math.max(1, Math.round((st.bytes || 0) / 1024))} KB，来自${st.source || '镜像'}）。`
        }
        if (st.phase === 'installing') return st.note || '正在关闭应用，装完会自动重开。'
        if (st.phase === 'failed') return st.error || '出错了，可以重试。'
        return ''
      }
      // 下载是服务端异步跑的，界面靠轮询看百分比。到终态就停，不无限问下去。
      const pollDl = async () => {
        for (let i = 0; i < 200; i += 1) {
          let st = null
          try {
            st = await jget('/update/status')
          } catch (e) {
            setDl({ phase: 'failed', error: `读不到进度（${e.message}）。可以再试一次。` })
            return
          }
          setDl(st)
          if (st.phase === 'prepared' || st.phase === 'failed' || st.phase === 'installing' || st.phase === 'idle') return
          await new Promise((r) => setTimeout(r, 700))
        }
        setDl({ phase: 'failed', error: '等太久还没下完，先按失败处理——网络好一点时可以重试。' })
      }
      const startDownload = async (version) => {
        if (!version) return
        const betaNote = upd?.channel === 'beta' ? ' beta 跟随 main 上 CI 成功的提交，仍可能不稳定，装前请留好备份。' : ''
        if (!window.confirm(`要下载 v${version} 到本地并校验，这一步不会重启应用。${betaNote}继续？`)) return
        setDl({ phase: 'downloading', version, bytes: 0, total: 0 })
        try {
          const r = await jpost('/update/download', { version, commit: upd?.commit || dl?.commit })
          if (!r.ok) {
            setDl({ phase: 'failed', version, error: r.error || '下载没能开始。', local: Boolean(r.local) })
            return
          }
          pollDl()
        } catch (e) {
          setDl({ phase: 'failed', version, error: `下载没能开始：${e.message}` })
        }
      }
      const startInstall = async (version) => {
        const v = version || dl?.version
        if (!v) return
        if (!window.confirm(`安装会先关掉 DeepSeek Harness，装完自己重开——不会弹任何窗口，所以中途看到它没了不用找它。没发出去的话先发完。现在装 v${v}？`)) return
        setDl({ ...dl, version: v, phase: 'installing', note: '正在准备安装…' })
        try {
          const r = await jpost('/update/install', { version: v, commit: dl?.commit || upd?.commit })
          if (!r.ok) {
            setDl({ ...dl, version: v, phase: 'failed', error: r.error || '安装没能开始。' })
            return
          }
          setDl({ ...dl, version: v, phase: 'installing', note: r.note || '正在关闭应用…装完会自己打开，中间不会有窗口。' })
        } catch {
          // 应用可能在响应发回来之前就退了——这时候报"失败"是错的。
          setDl({ ...dl, version: v, phase: 'installing', note: '正在关闭应用…装完会自己打开，中间不会有窗口。' })
        }
      }
      const curVer = s?.meta?.version || ''
      // 2026-12-10（复核 7）：从 beta 切回 release 也算有更新，但那是「切通道」不是「升版本」，
      // 按钮和说明要分开写，否则用户会以为 1.3.1 比 1.3.2 新。
      const switching = Boolean(upd && upd.installedChannel === 'beta' && upd.channel === 'release')
      const updateSource = upd?.source === 'npm' ? 'npm 上' : upd?.source === 'npmmirror 镜像' ? 'npmmirror 镜像上' : 'GitHub 上'
      const aboutCard = group('关于',
        '不会自动提醒新版本，想查就点「检查更新」。',
        h('div', null,
          rowTip('当前版本', curVer || '读不到',
            '插件自己记的版本号，和 GitHub 上 tag 对应的那个。'),
          h(UpdateChannelControl, { onChange: () => { setUpd(null); setDl(null) } }),
          h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', marginTop: '10px' } },
            h('button', { disabled: updBusy, onClick: checkUpdate },
              updBusy ? '正在查……' : '检查更新'),
            upd && upd.ok && upd.hasUpdate && upd.managed !== false
              ? h('button', {
                  disabled: Boolean(dl && (dl.phase === 'downloading' || dl.phase === 'installing')),
                  onClick: () => startDownload(upd.latest),
                }, dl && dl.phase === 'downloading' ? '正在下载……' : switching ? `下载并切回 v${upd.latest}` : `下载 v${upd.latest}`)
              : null,
            dl && dl.phase === 'prepared'
              ? h('button', { onClick: () => startInstall(dl.version) }, `现在重启并安装 v${dl.version}`)
              : null,
            upd && upd.ok && upd.hasUpdate
              ? h('a', {
                  href: upd.url || 'https://github.com/mochi-fish/dsh-fish/releases',
                  target: '_blank', rel: 'noopener noreferrer', className: 'ghlink',
                }, '或去 GitHub 手动下载')
              : null),
          // 结果只写一句人话。失败不吓人：国内 GitHub 时通时不通是常态。
          // 第三种情况单独处理：查到了最新版、但读不到自己装的是哪版——
          // 这时既不说"有新版"也不说"已最新"，只报告当前数据源给出的版本。
          upd
            ? h('p', { className: upd.ok ? (upd.hasUpdate ? 'ok' : 'hint') : 'warn', style: { margin: '8px 0 0' } },
                upd.ok
                  ? (upd.hasUpdate
                      ? (upd.local
                          ? `${updateSource}已经是 ${upd.latest} 了（你这台装的是开发版 ${upd.current || curVer}）。开发版不走自动升级，点右边的链接手动下载。`
                          : switching
                            ? `现在装的是 beta；正式版是 v${upd.latest}。点「下载」就切回正式版，数据不动。`
                            : `${updateSource}已经是 ${upd.latest} 了（你现在是 ${upd.current || curVer}）。点「下载」就能在这儿升级，不想用也可以去 GitHub 手动下。`)
                      : upd.known === false
                        ? `${updateSource}最新是 ${upd.latest}。这台机器上读不到自己装的版本号，所以不好替你判断是不是最新的——差得远就下载一次。`
                        : `已经是最新的（${upd.channel || 'release'} ${upd.latest}${upd.commit ? ' · ' + upd.commit.slice(0, 12) : ''}）。`)
                  : (upd.error || '查不到，过一会儿再试。'))
            : null,
          // 升级过程的状态：下载百分比 / 失败原因 / 就绪提示 / 安装中。
          // 失败时给「重试」，不用让人重新检查一遍。
          dl
            ? h('div', { style: { marginTop: '8px' } },
                h('p', { className: dl.phase === 'failed' ? 'warn' : (dl.phase === 'prepared' ? 'ok' : 'hint'), style: { margin: 0 } },
                  describeDl(dl)),
                dl.local
                  ? h('p', { className: 'hint', style: { margin: '4px 0 0' } },
                      '这台机器上装的是开发版（依赖指向源码目录），自动升级会用下载包覆盖源码，所以没走这条路。')
                  : null,
                dl.phase === 'failed' && dl.version
                  ? h('button', { style: { marginTop: '8px' }, onClick: () => startDownload(dl.version) }, '重试下载')
                  : null,
                (dl.phase === 'prepared' || dl.phase === 'failed') && dl.log
                  ? h('pre', {
                      style: {
                        marginTop: '8px', maxHeight: '140px', overflow: 'auto', fontSize: '11px',
                        lineHeight: '1.5', padding: '8px', borderRadius: '6px',
                        background: 'var(--dsw-alias-bg-l1)', whiteSpace: 'pre-wrap',
                      },
                    }, dl.log)
                  : null)
            : null,
          // 来源写出来，省得用户以为"查过=一定准"——镜像有缓存时会滞后。
          upd && upd.ok && upd.source
            ? h('p', { className: 'hint', style: { margin: '4px 0 0' } }, `（从 ${upd.source} 读到的）`)
            : null),
        h('div', { style: { marginTop: '12px', paddingTop: '10px', borderTop: '0.5px solid var(--dsw-alias-border-l2)' } },
          h('a', {
            href: 'https://github.com/mochi-fish/dsh-fish',
            target: '_blank', rel: 'noopener noreferrer', className: 'ghlink',
            title: '打开 GitHub 上的仓库',
          }, ghMark, 'GitHub'),
          h('p', { className: 'hint', style: { margin: '6px 0 0' } },
            '代码、更新记录、怎么装都在那边。觉得有用的话，点个 Star 就是最实在的支持。')))
      // 反馈页（2026-10-28 用户要求）：开发者 QQ + 交流群二维码。
      // 二维码是插件自带的 media/feedback-qr.jpg，由 /media 白名单路由出去，
      // 不引第三方图床——群图挂了这页就废了，而群图挂在别人服务器上并不可靠。
      // 两张卡都占满整行：反馈页内容少，半宽会让右边空一大块（宽屏下尤其明显）。
      //
      // 常见问题（2026-10-28 用户 m00416「点了没有反应」）：
      //   原来做成 `<a target="_blank">` 指向 /dsh-fish/faq，想在浏览器新窗口看全文。
      //   但宿主的信任栅栏只认 App 内置登录 cookie，新标签页直接敲路径一律 403——
      //   用户看到的就是「点了一下，什么都没发生」。现在改成**就地展开**：点按钮
      //   向 `/faq.data`（同源、带 cookie）取一次 JSON，在卡片里摊开一个可滚动的
      //   面板。不撑长页面（固定高度内滚动），也不依赖任何窗口策略。
      const faqOpenNow = async () => {
        if (faqOpen) { setFaqOpen(false); return }
        setFaqOpen(true)
        if (faq) return
        setFaqNote('读取中…')
        try {
          const d = await jget('/faq.data')
          setFaq(d)
          setFaqNote('')
        } catch (e) {
          setFaqNote(String(e && e.message ? e.message : e))
        }
      }
      const faqPanel = !faqOpen ? null : h('div', { className: 'faq-panel' },
        h('div', { className: 'faq-head' },
          h('span', { style: { fontWeight: 600 } }, faq?.title || '常见问题解答'),
          h('button', { onClick: () => setFaqOpen(false) }, '收起')),
        faqNote ? h('p', { className: 'warn' }, faqNote) : null,
        !faq ? null : h('div', { className: 'faq-body' }, faq.items.map((it, i) => h('div', { key: i, className: 'faq-qa' },
          h('div', { className: 'faq-q' }, `${i + 1}. ${it.q}`),
          it.a.map((p, j) => h('p', { key: j, className: 'faq-a' }, p))))))
      const feedbackPage = h('div', { className: 'page' },
        // 常见问题（2026-10-28 用户要求）：放最前面——反馈页本来就是「先看说明，再找人」。
        groupFull('常见问题',
          '权限、接别的渠道、上下文撑爆、遗忘机制、换对话——作者都写在里面了。点开就在下面展开，看完点「收起」。',
          h('button', {
            className: 'faq-btn',
            onClick: faqOpenNow,
          }, faqOpen ? '收起常见问题' : '常见问题解答', h('span', { className: 'arrow' }, faqOpen ? '↑' : '↓')),
          faqPanel),
        groupFull('找开发者',
          '插件不好用、发现 bug、有想要的功能，直接说。',
          h('div', { style: { fontSize: '13.5px', lineHeight: '1.9' } },
            h('div', null, '开发者 QQ：', h('span', { style: { fontWeight: 600 } }, '1264518494')),
            h('div', { className: 'hint', style: { margin: '8px 0 0' } },
              S('加好友备注「大肥鱼」。报错的话，附上「数据」页导出的运行日志，比截图好用；那份不含她的原话。')))),
        groupFull('交流群',
          '想看看别人怎么养、想闲聊、想问一句就走，进群。',
          h('div', { style: { maxWidth: '380px' } },
            h('img', {
              src: "data:image/jpeg;base64,/9j/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCATxA+YDASIAAhEBAxEB/8QAHAABAAIDAQEBAAAAAAAAAAAAAAYHAQMFBAII/8QAShAAAQMDAQYDBgMGBAUDAwMFAQACAwQFEQYHEiExQVETYXEUIjJSgZEzQmIIFSNyobEkNMHRFhdDU5JUguFVc/AlRGPxNUWisv/EABsBAQACAwEBAAAAAAAAAAAAAAAEBQIDBgEH/8QAOREAAgICAgIBAwMCBAUDBQEBAAECAwQRBRIhMRMGQVEUIjIVYRYjcYFCUlORsTM0oSRDwdHwYuH/2gAMAwEAAhEDEQA/AP1miIVkAsgE8AMr7iiLzk8AvSxjWjDQvAeZsLj0wvv2c/MvQi8B5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9aez/rXpRAeb2f9aez/AK16UQHm9n/Wns/616UQHm9n/Wns/wCtelEB5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9aez/rXpRAeb2f9aez/AK16UQHm9n/Wns/616UQHm9n/Wns/wCtelEB5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9aez/rXpRAeb2f9aez/AK16UQHm9n/Wns/616UQHm9n/Wns/wCtelEB5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9aez/rXpRAeb2f9aez/AK16UQHm9n/Wns/616UQHm9n/Wns/wCtelEB5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9aez/rXpRAeb2f9aez/AK16UQHm9n/Wns/616UQHm9n/Wns/wCtelEB5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9aez/rXpRAeb2f9aez/AK16UQHm9n/Wns/616UQHm9n/Wns/wCtelEB5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9aez/rXpRAeb2f9aez/AK16UQHm9n/Wns/616UQHm9n/Wns/wCtelEB5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9aez/rXpRAeb2f9aez/AK16UQHm9n/Wns/616UQHm9n/Wns/wCtelEB5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9aez/rXpRAeb2f9aez/AK16UQHm9n/Wns/616UQHm9n/Wns/wCtelEB5vZ/1p7P+telEB5vZ/1p7P8ArXpRAeb2f9az7OfmXoRAeV0DhyIK1kFvMFe5fJHcBAeIIt8sPVnArQeBx1XoCIi9AW2Fm9xPJa2t3iB3XsjbutAXgAAxgBfSIvAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQGCtM0e8Mjmt6IDwIts7N12R1RegzSjJLj0XpWqmH8PK2rwBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAfD27wRfaIDXTfg/VbFrpvwfqtiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIiIAiIgNdN+D9VsWum/B+q2IAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIvJJc7dHIY5K+lY8cC10rQR/VbYaqkm/Cq4JMc92QFe6YNyL6aGniCCPJfe61eA1Itu61C1vZAakX3uL53CgMImD2RAEWFlAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQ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wUbh2Faktk+bXf6aSE5/hyNIBX6FWFvjm3R+5hKmEikqLZRqD2aJlTU0e+0EHdccLw3LYRV3Fx8W5QQ+9lr2tJIHZX4sLP8AX3fkw/TwKQtX7PNljLTcLrUVGOYYA0FTOxbJND2iRk8FnilnZ8MkvvEKeLK02X2WfyNiil6NcMbIY2xxtDGAYa0DktiItJmEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREBrpvwfqti1034P1WxAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQGum/B+q2LXTfg/VbEAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAa6b8H6rYtdN+D9VsQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREBrpvwfqti1034P1WxAEREAREQBERAEREARFg5wcc+iAyi81Makh/jYHH3cJTGpMj/Gxu/lQHpTmvNAanxXiXG50wkRqfaHB+PD6ID0p1wvNEan2gh+PD6IDU+1cQPCQHpReZxqfasDHhFJDUioAZjwuqA9KwvPOan2hojx4XVKj2nxmeDjc6oD0rGV56k1PiMEONz8yVRqBueCB+rKA9GQmQvPVe0brPCAz+ZJ/aPCb4YBf1ygPQmV55jUeA0xgeJ1SQ1Hs4LMeJ1QHoyEyF53e0ey5aAZeqE1Hs3ADxEB6MjumQvOz2j2UlwHipD4/s53wPE6YQHpWF56c1Jhd4uN/8qU3tBif42N/ogPSi81Kaksf44Gfy4SmNSS7xsD5cID0p5LzUxqTI/wAXG70SA1JmeJcCPphAelF5ozU+0EPx4fRGGpNQQ/Hh9EB6euEXmBqfasEDwuiONT7VgY8IoD0ovNKan2hoZjwuqTmq8dojx4XVAelYXnqTU+Kzwsbn5kqvaQ9ng4x+ZAehMg8l56g1ADfBA/VlKg1AYzwgM/mQHoRaZzUeE3w8F/VYmNR4DTHjxOqA35CLzye0ezjcx4nUdFlxn9lyAPF6oDfkJkLzj2j2XOB4iM9o9lJcB4vRAejKyvPD7QacmQDxeixTmpML/Fxv/lQHpReamNSY3+Nje6JSmpLX+Pj9OEB6eqLzUxqS5/i4x+UpTGp8V3i43eiA9KLzQmpM7hLgR9EjNT7QQ/Hh9EB6euEXmb7T7T72PC6Jmp9q6eGgPTz4ovM81PtIDceF1SU1PtDdzHh9UB6VheeoNT7Q0RY8PqlT7T4rPBxu9UB6VjIXnqjUhzPBxj8yVBqBu+EB+rKA9GR3TIXnqPaBG0xAb3VJzUCBvhgF/VAeg8OacOa88xqPAaWAeJ17JIaj2cbmPF69kB6EyO60kz+y5AHi9l8t8c0vEDxEB6P9UyvPH7R7Md7HidEg9oMDjKB4v5UB6EXnp/afBd4uN/8AKlN7QY3+Nje/KgPSi81Kaktf4+P04SmNSXv8bG7+VAekeSLzU5qfFd4mAwckhNT4zhJjw+hQHpReZntPtBD8eH0QGp9p97HhdEB6UXmzU+09PDWHmp9oAbjwuqA9Sx0yvPKan2hu5jw+qVHtPjMEWNzqgPQi89T7SJWeDjd65Sq9pBZ4GP1ZQHoymQvPU+0Yb4IGfzZSo9o8JhiA3uqA9HJMhaZzUeA3w8b/AFXzKaj2cFgHidUB6EXnkNR7MN0DxOqzmo9k6eKgN+R3TK87fH9myQPESLxzAS8DxOiA9GVlean9o8BxlA8X8qUxqTE/xsb3RAehZXmpfaC1/jYz+VKY1Pv+MBjPu4QHpKLzU5qTI7xcbv5UhNT4zvEwGDlhAelF5oTU+O4Px4fQ9UYan2gh2PC6ID0ovMDU+08QPC6IfafaccPDQHp58UXmeakVADceF1SU1PtDQzHh9UB6OmVleao9p8ZgixudUqjUiRng43fzZQHoTIXnqjUAs8AD9WUqPaMN8IDP5soD0LK81R7QIm+EBvdV9TGfwWeHjf6oDei+Wb26N7mvpAEREAREQBERAa6b8H6rYtdN+D9VsQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREBrpvwfqti1034P1WxAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQGum/B+q2LXTfg/VbEAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAEREAREQBERAa6b8H6rYtdN+D9VsQBERAEREAREQBERAEREAREQBERAEREARFhNgyiLGR3QGUWEygMosHzRAZRYymQgMoiwgMoiIAiIgCIiAIiIAiIgCIiAIiIAiLHBAZRYysoAiIgCIiAIiIAiIgCIiAIiIAiIgCIiAIsIgMosZTyQGUREAREQBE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",
              alt: 'dsh-fish 交流群④二维码',
              style: {
                width: '100%', display: 'block', borderRadius: '10px',
                border: '0.5px solid var(--dsw-alias-border-l2)',
              },
            }),
            // 2026-12-19：换成 4 群（1051444742）的二维码；下面同时写群号，
            // 扫码扫不出来时，复制群号去搜也行。
            h('div', { className: 'hint', style: { margin: '10px 0 0' } },
              '群号：1051444742 —— 扫码进群，或者复制这个号去搜。'))))
      // 顺序是用户定的：①手上能用什么 ②为什么默认只放这几个 ③关于（版本 / 检查更新 / GitHub）。
      // 「关于」放最后——它是这个页的收尾，不是打开就要看的东西。

      // ---------------------------- 出门 ----------------------------
      // 用户 m07453：让她自己出门去别的工作区干活，回来再判这趟算不算数。
      // 「出门」不是配置（没有自动保存提示），是一次动作——所以不进 AUTO_SAVE_TABS。
      // 这一块的 state 在组件开头（读不到状态时会提前 return，hook 不能写在那之后）。

      // 说明卡看过一遍才放开三个入口（2026-10-30，用户 m01904）。
      // 只记本地配置——挪了数据目录要重新点一次，这是有意的。
      async function doAckOuting() {
        setOutingBusy(true)
        setOutingMsg('')
        try {
          await jpost('/outing', { action: 'ack' })
          setOuting(await jget('/outing'))
        } catch (e) {
          setOutingMsg(`没能记下来：${e.message}`)
        } finally {
          setOutingBusy(false)
        }
      }

      async function doStartOuting() {
        const ws = outingPick || outing?.workspaces?.[0]?.id || ''
        if (!ws) { setOutingMsg('先选一个工作区。'); return }
        setOutingBusy(true)
        setOutingMsg('正在准备……')
        try {
          const row = (outing?.workspaces ?? []).find((w) => w.id === ws)
          const reuseSession = outingReuse && row?.last?.sessionId ? row.last.sessionId : ''
          await jpost('/outing', { action: 'start', workspaceId: ws, sessionId: reuseSession })
          const next = await jget('/outing')
          setOuting(next)
          setOutingMsg(reuseSession ? '回到上次那条对话了，接着做。' : `${SELF_SHE}出门了，现在在「${row?.title || ws}」那边。`)
        } catch (e) {
          setOutingMsg(`没送出去：${e.message}`)
        } finally {
          setOutingBusy(false)
        }
      }

      // 出门口袋（2026-10-28，用户 m01145 拍板「干活模式」）：
      // 干净工作区 + 读拦截 + 保留记忆工具。口袋是一个从没写过记忆的空目录，
      // 每轮注入只剩骨架——她带过去的只有出门那一刻的自己。
      // 2026-10-30（用户 m00972）：口袋也能选「新建一条」还是「接着上次那条」。
      async function doStartPocket() {
        setOutingBusy(true)
        setOutingMsg('正在准备……')
        try {
          const reuseSession = outingReuse && outing?.pocket?.last?.sessionId ? outing.pocket.last.sessionId : ''
          await jpost('/outing', { action: 'start', pocket: true, sessionId: reuseSession })
          setOuting(await jget('/outing'))
          setOutingMsg(reuseSession
            ? '回到园区里上次那条对话了，接着做。'
            : S('她去园区了，新开了一条对话。第一次去时那边没有项目笔记、交接记录；用过以后会留下这个工作区自己的记录。她做出来的文件在园区目录里。'))
        } catch (e) {
          setOutingMsg(`没送出去：${e.message}`)
        } finally {
          setOutingBusy(false)
        }
      }

      // 纪念品（0.6.17）：她问「这件能带回去吗」，这里点头或摇头。
      async function doDecideKeepsake(id, yes) {
        setOutingBusy(true)
        setOutingMsg(yes ? '正在带回来……' : '正在回绝……')
        const refreshOuting = () => jget('/outing').then(setOuting).catch(() => {})
        try {
          const r = await jpost('/outing', { action: 'keepsake', id, yes })
          setOuting(await jget('/outing').catch(() => outing))
          setOutingMsg(
            yes
              ? (r?.ok ? S('带回来了，收在她家的纪念品文件夹里（按日期分）。') : `没带成：${r?.note ?? '不知道哪一步没成'}`)
              : S('没带。她那边会知道这个不让带。'),
          )
        } catch (e) {
          setOutingMsg(`没处理成：${e.message}`)
          // 多半是别的地方先答了：刷新一下，别还留着这一行
          refreshOuting()
        } finally {
          setOutingBusy(false)
        }
      }

      async function doEndOuting(keep, drop = []) {
        setOutingBusy(true)
        setOutingMsg(S('正在叫她回来……'))
        try {
          const r = await jpost('/outing', { action: 'end', kept: keep, rejectedIds: drop })
          setOuting(await jget('/outing'))
          // 文案必须跟实现一致（0.7.4，用户 m00659 B）：原来写成「那部分判断会被跳过」，
          // 而 0.6.12 起 kept=false 根本没写 outing-reject 标记 → 一条都没跳过。
          // 现在 kept=false 会把这一趟的条目全部标上，所以要把真实条数说出来。
          const autoN = Number(r?.rejected ?? 0)
          const held = Number(r?.held ?? 0)
          setOutingMsg(
            r?.marked === false
              ? `叫回来了，但${unmarkedEndText(r, '出门时')}`
              : (r?.tampered || r?.status === 'pending')
                // issue #68：对不上时这趟先整趟不算，人的选择存下来，核对通过后照办。
                ? `这趟的记录对不上，先没算数${held ? S(`（她这趟写的 ${held} 条先全部跳过）`) : ''}。人已经回来了，能力也收回；把记录恢复成出门时的样子，再点「核对一次」。` +
                  (keep === false
                    ? '核对通过后，这趟照你选的不算。'
                    : autoN > 0
                      ? `核对通过后，你划掉的 ${autoN} 条不算，其余的算上。`
                      : '核对通过后，这趟就算数。')
                : keep === false
                  ? (autoN > 0
                      ? `叫回来了。这趟不算数：${SELF_SHE}写的 ${autoN} 条全部跳过，不会算成${SELF_SHE}的成长。`
                      : S('叫回来了。这趟不算数——她这趟什么都没写，所以没有要跳过的。'))
                  : autoN > 0
                    ? `叫回来了。划掉了 ${autoN} 条，那几条不算，其余的照常算。`
                    : '叫回来了。这趟算数。',
          )
          setOutingEndAsk(false)
        } catch (e) {
          setOutingMsg(`没能叫回来：${e.message}`)
        } finally {
          setOutingBusy(false)
        }
      }

      // 复核之后说清这趟是怎么结的（issue #68）：照回家时的选择，可能整趟不算、可能划掉了几条。
      // 出门和请神共用。
      const reviewDoneText = (r, rec) => {
        if (!r?.ok) return '还是对不上，没算数。'
        if (rec?.status === 'rejected') return '核对通过，这趟照你选的不算。'
        const n = Number(r?.rejected ?? 0)
        return n > 0 ? `核对通过，这趟算数，你划掉的 ${n} 条不算。` : '核对通过，这趟算数。'
      }
      // 回家时「不算」的标记没写进去（issue #68）：这趟不落成算 / 不算，留在等复核，
      // 核对时照人的选择补写。写到一半失败的，有一些已经标上了。出门和请神共用。
      const unmarkedEndText = (r, when) =>
        `「不算」的标记${r?.markedPart ? '只写进去一部分' : '没写进去'}（${r?.markWhy || '写记录失败'}），这趟写的${r?.markedPart ? '有一些' : ''}眼下还算着。` +
        (r?.tampered ? `记录也对不上：先把记录恢复成${when}的样子，` : '这趟先留在下面那张卡上：等记录能写了，') +
        '再点「核对一次」，照你选的结。'
      // 「还没算数」卡的标题（issue #68）：先标掉过条目的才说「还没算数」；
      // 一条也没先标掉的（标记没写进去、升级前留下的请神），她写的一直算着，只能说「还没结完」。
      const pendingTitle = (p, kind) => {
        const held = Number(p?.held ?? 0) > 0
        const head = kind === 'outing'
          ? (held ? '上一趟还没算数' : '上一趟还没结完')
          : (held ? '上一次请神还没算数' : '上一次请神还没结完')
        return head + (p?.unmarked && p?.okNow ? '：「不算」的标记没写进去' : p?.checkable === false ? '' : '：记录被篡改过')
      }
      // 「还没算数」卡上，核对通过之后会怎么结（issue #68）。出门和请神共用。
      const reviewPlanText = (p) => {
        const n = Number(p?.dropped ?? 0)
        const fix = p?.unmarked && (p?.autoRejected || n > 0) ? '先照你选的补上标记，' : ''
        if (p?.autoRejected) return `点「核对一次」，${fix}这趟照你回家时选的不算。`
        if (n > 0) return `点「核对一次」，${fix}这趟算数，你回家时划掉的 ${n} 条不算。`
        return Number(p?.held ?? 0) > 0 ? '点「核对一次」，这趟就算数。' : '这趟写的一直算着，点「核对一次」只是把这趟结掉。'
      }
      // 「核对一次」能点时先说为什么能点（issue #68）：出门时没记下基线的那趟核对不了、按能结算算，
      // 不能说成「已经对得上了」——卡片标题里的原因正写着「没记下她自己的记录」。
      const reviewNowText = (p) =>
        p?.checkable === false ? '这趟开始时没记下能比对的记录，没法核对。' : '现在记录已经对得上了。'
      // 还没核对时这趟眼下是什么样：标记没写进去的、升级前挂上的请神 pending，都没有先标掉的条目，
      // 她写的一直算着，不能说成「先全部不算」「还没算数」。
      const heldText = (p) =>
        p?.unmarked
          ? '回家时「不算」的标记没写进去，这趟写的眼下还算着。'
          : Number(p?.held ?? 0) > 0
            ? `这趟${SELF_SHE}写的 ${p.held} 条先全部不算。`
            : S('这趟没有先标掉的条目，她写的一直算着。')

      // 核对上一次没算数的那趟（0.6.32）：记录恢复后重新比对，通过就当场算数。
      async function doReviewPending() {
        setOutingBusy(true)
        setOutingMsg('正在重新核对……')
        try {
          // 带上卡上那一趟（issue #68）：两趟都在等时，别的窗口刚结掉这一趟，
          // 服务端取到的就是下一趟——人没看过它的卡，要回 409，不能顺手结掉。
          const card = outing?.pendingReview ?? null
          const r = await jpost('/outing', { action: 'review', sessionId: card?.sessionId || '', startedAt: card?.startedAt ?? null })
          setOuting(await jget('/outing'))
          setOutingMsg(reviewDoneText(r, r?.outing))
        } catch (e) {
          setOutingMsg(`核对没过：${e.message}`)
          jget('/outing').then(setOuting).catch(() => {})
        } finally {
          setOutingBusy(false)
        }
      }

      // 请神（2026-10-28）：把一条正在用的对话临时交给她。
      // 不做「人格设定」——请神只是把此刻的她借过去，结束时撤销，那条对话恢复原样。
      // 这一块的 state 也在组件开头，理由同「出门」。

      async function loadPossess() {
        try { setPossess(await jget('/possession')) } catch { /* 拿不到就保持原样 */ }
      }

      async function doStartPossess() {
        const sid = possessPick || possess?.sessions?.[0]?.sessionId || ''
        if (!sid) { setPossessMsg('先选一条现在开着的对话。'); return }
        setPossessBusy(true)
        setPossessMsg('正在接入……')
        try {
          await jpost('/possession', { action: 'start', sessionId: sid })
          await loadPossess()
          setOuting(await jget('/outing').catch(() => outing))
          setPossessMsg(S('接上了。从你在那条对话里说的下一句话开始，回你的就是她。'))
        } catch (e) {
          setPossessMsg(`没接上：${e.message}`)
        } finally {
          setPossessBusy(false)
        }
      }

      async function doEndPossess(keep = true, drop = []) {
        setPossessBusy(true)
        setPossessMsg(S('正在让她回去……'))
        try {
          const r = await jpost('/possession', {
            action: 'end',
            sessionId: possess?.active?.sessionId ?? '',
            kept: keep,
            rejectedIds: keep ? (drop ?? []) : [],
          })
          await loadPossess()
          setOuting(await jget('/outing').catch(() => outing))
          setPossessEndAsk(false)
          setPossessDrop([])
          const n = Number(r?.rejected ?? 0)
          const held = Number(r?.held ?? 0)
          // 文案要跟结算一致（与出门 0.7.4 的修法同一套）：说「不算数」就得说清几条被跳过。
          setPossessMsg(
            r?.marked === false
              ? `回去了，但${unmarkedEndText(r, '接管前')}`
              : r?.tampered
              // issue #68：对不上时这趟先整趟不算（以前只是嘴上说，标记一条没写），人的选择留到核对通过再照办。
              ? `${SELF_SHE}回去了，但这趟先不算数：${r?.verify?.why || '记录对不上'}${held ? S(`（她这趟写的 ${held} 条先全部跳过）`) : ''}。把记录恢复成接管前的样子，再点「核对一次」。` +
                (keep === false
                  ? '核对通过后，这趟照你选的不算。'
                  : n > 0
                    ? `核对通过后，你划掉的 ${n} 条不算，其余的算上。`
                    : '核对通过后，这趟就算数。')
              : keep === false
                ? (n > 0
                    ? `回去了。这趟不算数：${SELF_SHE}写的 ${n} 条全部跳过，不会算成${SELF_SHE}的成长。`
                    : S('回去了。这趟不算数。不过这趟她什么都没写，所以没有要跳过的。'))
                : n > 0
                  ? `回去了。划掉了 ${n} 条，那几条不算，其余的照常算。`
                  : r?.note?.ok
                    ? '回去了，那条对话里补了一句交接：「（大肥鱼回去了，这条对话还给你。）」'
                    : `回去了，那条对话恢复原样${r?.note?.why ? `（那句交接没写进去：${r.note.why}）` : ''}。`,
          )
        } catch (e) {
          setPossessMsg(`没能让${SELF_SHE}回去：${e.message}`)
        } finally {
          setPossessBusy(false)
        }
      }

      // 核对上一次没算数的请神（与出门 /outing 的 review 同一套）。
      async function doReviewPossession() {
        setPossessBusy(true)
        setPossessMsg('正在重新核对……')
        try {
          const card = possess?.pendingReview ?? null
          const r = await jpost('/possession', { action: 'review', sessionId: card?.sessionId || '', startedAt: card?.startedAt ?? null })
          await loadPossess()
          setPossessMsg(reviewDoneText(r, r?.possession))
        } catch (e) {
          setPossessMsg(`核对没过：${e.message}`)
          loadPossess()
        } finally {
          setPossessBusy(false)
        }
      }

      const possessActive = possess?.active ?? null
      const possessSessions = possess?.sessions ?? []
      const possessTarget = possessPick || possessSessions[0]?.sessionId || ''
      // 下拉里要显示「对话框的名字」，不是会话 id 尾巴（2026-10-29 用户 m00761）：
      // 名字由服务端从 session/title 事件里读出来；重名时补上工作区目录名区分，
      // 还没起名字的给一句人话，不再把 id 甩给人看。
      const possessWhere = (p) => String(p ?? '').split(/[\\/]/).filter(Boolean).pop() || ''
      const possessNameCount = new Map()
      for (const s of possessSessions) {
        const k = String(s?.title ?? '')
        possessNameCount.set(k, (possessNameCount.get(k) || 0) + 1)
      }
      const possessName = (s) => {
        const t = String(s?.title ?? '').trim() || '还没起名字的对话'
        const dup = (possessNameCount.get(String(s?.title ?? '')) || 0) > 1
        const w = dup ? possessWhere(s?.cwd) : ''
        return w ? `${t} · ${w}` : t
      }

      const awayNowUI = outing?.away ?? null
      const isOut = awayNowUI?.kind === 'outing'
      // issue #68 第 5 条：原来按名字里含「口袋/园区」判，名字像的普通工作区也会被当成园区。
      // 0.9.5 改成拿目录名跟工作区名比，可园区那趟的工作区名是「工作园区」，永远对不上。
      // 现在由服务端按登记的工作区 id 或目录认（away.atPocket）。
      const inPocketOuting = awayNowUI?.atPocket === true
      const wsList = outing?.workspaces ?? []
      const recentOutings = (outing?.outings ?? []).slice(-6).reverse()
      const outPick = outingPick || wsList[0]?.id || ''
      const outPickRow = wsList.find((w) => w.id === outPick) ?? null
      const outingDisabled = Boolean(outing?.away?.kind)
      // 说明卡确认过没有（2026-10-30，用户 m01904）：没确认时三个入口按钮先灰着。
      const outingAck = outing?.ack === true

      // 回家审查：比对结果先给她自己看，不是点完才告诉她「对不上」。
      // 2026-10-30（用户 m00650 第三版）：字节数不摆正文——给人看的是「多了什么」。
      const verifyText = (v) => {
        if (!v) return '还没核对。'
        if (v.checkable === false) return S('这趟出门前没记下她自己的记录，回来没法核对。')
        if (v.ok === true) return '出门前的记录没被改过。'
        return `这段记录对不上：${v.why || '内容对不上'}`
      }
      // 清单只摆最近那些条（issue #68）：摆不下的照常算，整趟不算时也一起标上，要说一声。
      const moreThanListed = (since) => {
        const total = Number(since?.total ?? 0)
        const shown = (since?.items ?? []).length
        return total > shown ? `清单只列出最近 ${shown} 条，更早的 ${total - shown} 条没法单独划掉，照常算；点「整趟不算」会连它们一起不算。` : ''
      }
      const outingStatusText = (o) =>
        o.status === 'active'
          ? '还没回来'
          : o.status === 'pending'
            ? '等着核对'
            : o.status === 'rejected'
              ? '这趟不算'
              : '已算数'
      const outingRows = recentOutings.map((o) =>
        h('div', { style: { display: 'flex', gap: '10px', justifyContent: 'space-between' } },
          h('span', null,
            o.workspaceName || o.workspaceId || '别的工作区',
            o.diaries ? h('span', { className: 'hint', style: { marginLeft: '6px' } }, `· 日记 ${o.diaries} 篇`) : null,
            o.keepsakes ? h('span', { className: 'hint', style: { marginLeft: '6px' } }, `· 带回来 ${o.keepsakes} 件`) : null),
          h('span', { className: 'hint', style: { margin: 0 } },
            `${outingStatusText(o)} · ${new Date(o.startedAt).toLocaleDateString()}`)))

      const outingPage = h('div', { className: 'page' },
        // 关于出门的说明卡（2026-10-30，用户 m00650 / m01100）：文字来自 OUTING_INTRO，
        // 一个元素一段；「送她出门：」「请神：」把冒号前当小标题加粗，这么长的说明才扫得动。
        h('div', { className: 'card full' },
          h('h3', null, '关于出门'),
          adv('点开详细了解',
          ...OUTING_INTRO.map((line, i) => {
            const cut = line.indexOf('：')
            const label = cut > 0 && cut <= 6 ? line.slice(0, cut) : ''
            return h('p', {
              key: `outing-intro-${i}`,
              style: {
                margin: i === OUTING_INTRO.length - 1 ? 0 : '0 0 8px',
                fontSize: '13px',
                lineHeight: 1.7,
              },
            },
              label ? h('strong', null, `${label}：`) : null,
              label ? line.slice(cut + 1) : line)
          }))),

        // 确认门（2026-10-30，用户 m01904）：没点过「我知道了」，三个入口按钮先灰着。
        // 只做在界面——服务端拦住会把命令行与旧用例一起挡掉，而这里要挡的是误点。
        outingAck
          ? null
          : groupFull('先确认一下',
              S('出门是测试版功能。它是真的把一条对话交出去、也真的会读那边的文件——最坏的情况不是数据坏了，是她会把不该看的内容写进日记，而日记撤不回。'),
              h('div', { className: 'row', style: { alignItems: 'center', gap: '10px' } },
                h('button', { disabled: outingBusy, onClick: doAckOuting }, outingBusy ? '正在记……' : '我知道了，开始用'),
                h('span', { className: 'hint', style: { margin: 0 } }, '点过之后不再问；说明随时在上面的卡里。')),
              h('p', { className: 'hint', style: { margin: '8px 0 0' } },
                '第一次用，先试「工作园区」：一个不带项目记录的工作区。')),

        groupFull('现在在哪',
          S('她在家还是在外；在外时家里的定时日程暂停。'),
          isOut
            ? h('div', null,
                h('p', { style: { margin: '0 0 6px', fontWeight: 600 } },
                  awayNowUI.line || '现在在外面'),
                // 写清是哪条对话（0.6.26，用户 m03194）：工作区 + 对话名字 + 第几趟。
                // 2026-10-30（用户 m00650）：会话短号对用户没意义，从正文里去掉——
                // 真要排查时看 possessions/outings 台账就够了。
                h('p', { className: 'hint', style: { margin: '0 0 4px' } },
                  [
                    `在「${awayNowUI.outing?.workspaceName || '那个工作区'}」`,
                    awayNowUI.sessionTitle ? `的「${awayNowUI.sessionTitle}」这条对话里` : '的一条对话里',
                    awayNowUI.tripNo ? ` · 第 ${awayNowUI.tripNo} 趟` : '',
                  ].join('')),
                awayNowUI.warning
                  ? h('p', { style: { margin: '0 0 4px', color: '#e5534b', fontWeight: 600 } }, awayNowUI.warning)
                  : null,
                h('p', { className: 'hint' },
                  S('她在外面写下的，一落进记录就先算上了；叫她回家时，你可以划掉其中几条，或者整趟不算。回来时会先核对她自己的记录有没有被人改过（人为或意外篡改）；如果对不上，这趟就先整趟不算——人照样回家、能力也收回，等你恢复记录、点一下核对再照你的选择结算。')),
                h('p', { className: 'hint' },
                  verifyText(awayNowUI.verify),
                  outing?.identityFrozen ? S(' 她带出去的是出门那一刻的身份；家里之后的变化，这趟她看不到。') : ''),
                // 想念天数（0.6.16，用户 m01677）：只写事实——第几天，不替她抒情。
                // 2026-10-30（用户 m00650）：不再 +1——tripDays 本身就从「今天算第 1 天」起算。
                awayNowUI.tripDays > 0
                  ? h('p', { className: 'hint' }, `这趟出门已经第 ${awayNowUI.tripDays} 天了。`)
                  : null,
                // 留话：这趟出门里她以 user 身份写进自己事件流的那几句。
                (outing?.letters ?? []).length
                  ? h('div', { style: { marginTop: '8px', fontSize: '13px', lineHeight: '1.8' } },
                      h('p', { className: 'hint', style: { margin: '0 0 4px' } }, S('这趟出门，她想对你说：')),
                      ...(outing?.letters ?? []).map((l) => h('div', { key: l.id }, l.text)))
                  : null,
                // 纪念品（0.6.17）：她问「这件能带回去吗」，只有这里点头才会真的复制。
                // 2026-10-30（用户 m00650 第三版）：按钮直接说结果，别提「目录」——
                // 真身是 keepsakes/<日期>/，写「纪念品目录」会让人去找一个不存在的中文文件夹。
                (outing?.keepsakes?.pending ?? []).map((k) =>
                  h('div', { key: k.id, style: { marginTop: '8px', padding: '8px', border: '1px solid var(--border, #333)', borderRadius: '8px', fontSize: '13px' } },
                    h('p', { style: { margin: '0 0 4px' } },
                      S('她想把这件东西带回家：'),
                      h('strong', null, k.rel),
                      h('span', { className: 'hint', style: { marginLeft: '6px' } },
                        `${Math.max(1, Math.round(Number(k.size || 0) / 1024))} KB`)),
                    k.why ? h('p', { className: 'hint', style: { margin: '0 0 6px' } }, k.why) : null,
                    h('p', { className: 'hint', style: { margin: '0 0 6px' } },
                      S('带回来的会收进她家的纪念品文件夹里（按日期分）。')),
                    h('div', { className: 'row' },
                      h('button', { disabled: outingBusy, onClick: () => doDecideKeepsake(k.id, true) }, '带回来'),
                      h('button', { disabled: outingBusy, className: 'ghost', onClick: () => doDecideKeepsake(k.id, false) }, '不用带')))),
                outingEndAsk
                  ? h('div', null,
                      h('p', { className: 'hint', style: { marginTop: '8px' } },
                        // 2026-10-29（用户 m01581，真机）：原来写「你这边没有她可用的工具」，
                        // 这是**事实错误**——她的那几个工具是插件级全局注册的，口袋那条会话里
                        // 一样在手上（只是没有那个工作区的 bash/read/write）。空清单的真实原因
                        // 是她一条没写，不是她没有工具。
                        (awayNowUI.since?.total ?? 0) === 0
                          ? (inPocketOuting
                              ? S('这趟她去的是园区。清单空着，通常就是这趟她没写下什么。算不算，你说了算。')
                              // issue #68 起清单和结算同一个口径，记账行一条不收：写日记、评视频只留一行记账，
                              // 不会出现在这里，所以不能再拿它们举例。
                              : S('这趟她没写新东西，所以没有可以划掉的。只跟你聊天不算她做的事；她写的日记、评的视频也不在这张清单里。想让她留下点什么，就让她在那边记一条自己的想法或判断，回来这里才会出现可勾的条目。'))
                          : `这趟${SELF_SHE}写了 ${awayNowUI.since?.total ?? 0} 条记录。默认全算上；不想要的，把前面的勾去掉。${SELF_SHE}拒绝过或推翻过的会单独标出来——只挑好听的话留下，等于把这趟教坏。` +
                            moreThanListed(awayNowUI.since)),
                      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px', maxHeight: '260px', overflow: 'auto' } },
                        ...(awayNowUI.since?.items ?? []).map((it) => {
                          const on = !outingDrop.includes(it.id)
                          return h('label', { key: it.id, style: { display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: '13px', lineHeight: '1.6' } },
                            h('input', {
                              type: 'checkbox',
                              checked: on,
                              disabled: outingBusy,
                              onChange: (e) => setOutingDrop((prev) => e.target.checked ? prev.filter((x) => x !== it.id) : [...prev, it.id]),
                            }),
                            h('span', null,
                              // pushback = type==='refusal' || verdict==='refuted'（她拒绝过 / 推翻过自己），
                              // 不是「不想放弃」——标记要跟语义对得上（2026-10-30 用户 m00650 第三版核对）。
                              it.pushback ? h('strong', { style: { marginRight: '6px' } }, S('（她拒绝过或推翻过的）')) : null,
                              it.text))
                        })),
                      h('div', { className: 'row', style: { marginTop: '8px' } },
                        h('button', { disabled: outingBusy, onClick: () => doEndOuting(true, outingDrop) }, '这趟算数'),
                        h('button', { disabled: outingBusy, className: 'ghost', onClick: () => doEndOuting(false, []) }, '整趟不算'),
                        h('button', { disabled: outingBusy, className: 'ghost', onClick: () => { setOutingEndAsk(false); setOutingMsg('') } }, '先等等')))
                  : h('div', { className: 'row', style: { marginTop: '8px', alignItems: 'center' } },
                      h('button', { disabled: outingBusy, onClick: () => { setOutingDrop([]); setOutingEndAsk(true) } }, S('叫她回家')),
                      h('span', { className: 'hint', style: { margin: 0 } }, '回来时会先让你核对')))
            : awayNowUI?.kind === 'possession'
              ? h('div', null,
                  h('p', { style: { margin: '0 0 6px', fontWeight: 600 } },
                    awayNowUI.line || '现在在这条对话里替人说话'),
                  // 2026-10-29（用户 m01474）：把「护栏是共用的」写明白。
                  // 2026-10-30（用户 m00650 第三版，并纠正原第三版的一句事实错误）：
                  // 护栏只作用于**这一条**被接管的对话——别的对话照常，不会全被拦；
                  // 结束也只能在界面里点，不能让她自己结束（第三版原文「所有对话都不能修改」「只能由用户消息覆盖」都不成立）。
                  h('p', { className: 'hint' },
                    S('这段时间，这条对话里回你话的是她，不是原来那个。护栏是这条对话共用的：分不出谁在打字，所以只有这条被接管的对话碰不到她家里的东西（屋子、记忆、对话、配置）——调用里带着这些路径的，读和写都会被一起拦下来；别的对话不受影响。回你话的也不再是原来的助手。结束只能在界面里点。')),
                  h('p', { className: 'hint' },
                    S('这期间她说过的话会留在上下文里（可能会干扰这条对话原本的工作），结束时系统会补一句「（大肥鱼回去了，这条对话还给你。）」，帮原来的助手接回人格。想完全干净，就新开一条对话。')))
              : h('p', { className: 'dim', style: { margin: 0 } }, '在家。没有出门。'),

          outingMsg ? h('p', { className: 'hint', style: { marginTop: '10px' } }, outingMsg) : null,

          // 上一趟被拒收的那趟（0.6.32，用户 2026-10-29 真机要求）：
          // 以前 pending 只剩「等确认」三个字，没有原因、也没有下一步，
          // 结果人和文件都在，却是死路。这里把原因和复核按钮一起摆出来。
          (outing?.pendingReview ?? null)
            ? h('div', { style: { marginTop: '10px', padding: '8px', border: '1px solid var(--border, #333)', borderRadius: '8px', fontSize: '13px' } },
                h('p', { style: { margin: '0 0 4px', fontWeight: 600 } }, pendingTitle(outing.pendingReview, 'outing')),
                h('p', { className: 'hint', style: { margin: '0 0 4px' } },
                  // 2026-10-30（用户 m00650 第三版第 21 条）：不再摆会话短号——
                  // 对普通用户来说那是一串看不懂的编号。
                  `${outing.pendingReview.workspaceName || '那个工作区'} · ${outing.pendingReview.reason || '对不上'}`),
                h('p', { className: 'hint', style: { margin: '0 0 6px' } },
                  outing.pendingReview.okNow
                    ? reviewNowText(outing.pendingReview) + reviewPlanText(outing.pendingReview)
                    : `人已经回家了，能力也收回，${heldText(outing.pendingReview)}把记录恢复成出门时的样子，再来点「核对一次」。`),
                h('div', { className: 'row', style: { alignItems: 'center' } },
                  h('button', { disabled: outingBusy || !outing.pendingReview.okNow, onClick: () => doReviewPending() }, '核对一次'),
                  outing.pendingReview.okNow ? null : h('span', { className: 'hint', style: { margin: 0 } }, '还没恢复')))
            : null,

          // 最近几趟并进这张卡（0.6.16，用户 m01613：信息与台账重复，合并）。
          recentOutings.length
            ? h('div', { style: { marginTop: '12px', fontSize: '13px', lineHeight: '1.9' } },
                h('p', { className: 'hint', style: { margin: '0 0 4px' } }, '最近的几趟：'),
                ...outingRows)
            : null),

        groupFull('工作园区（专门干活用）',
          S('一个固定的工作区，专门用来干活。第一次去时不带项目记录，用过以后会留下这个工作区自己的记录和文件。她带过去的，只有出门那一刻的自己。'),
          !outing
            ? h('p', { className: 'hint' }, '正在读园区……')
            : h('div', null,
                h('p', { className: 'hint', style: { margin: '0 0 8px' } },
                  '工作园区在：' + (outing.pocket?.path || '（还定不下来）') +
                    (outing.pocket?.registered ? '' : '（第一次用时会自动登记成一个工作区）')),
                h('div', { className: 'row' },
                  h('button', {
                    disabled: !outingAck || outingDisabled || outingBusy,
                    onClick: doStartPocket,
                  }, outingBusy ? '正在准备……' : S('让她去园区'))),
                // 2026-10-30（用户 m00972）：园区也可以接着上次那条会话做，
                // 不必每趟从白纸开始；不勾就是新开一条。
                outing.pocket?.last?.sessionId
                  ? h('label', { style: { display: 'flex', gap: '8px', alignItems: 'flex-start', marginTop: '8px', fontSize: '13px', lineHeight: '1.6' } },
                      h('input', {
                        type: 'checkbox',
                        checked: outingReuse,
                        disabled: outingDisabled || outingBusy,
                        onChange: (e) => setOutingReuse(e.target.checked),
                      }),
                      h('span', null,
                        '接着上次做（回到工作园区里上次那条对话）',
                        h('span', { className: 'hint', style: { display: 'block', margin: '2px 0 0' } },
                          '上次是 ' + new Date(outing.pocket.last.startedAt).toLocaleDateString() +
                          ' 去的。不勾就新开一条。')))
                  : null,
                h('p', { className: 'hint', style: { marginTop: '8px' } },
                  S('能不能写到别的目录，看这个工作区的权限设置（沙箱或全部权限）。她做出来的文件在园区目录里。')),
                h('p', { className: 'hint', style: { marginTop: '8px', fontWeight: 600 } },
                  S('别把她送到放着插件源码的工作区：在那边她能读到自己不该看的文件（禁令的完整清单就写在源码里）。只是干活的话，用园区最稳妥。')))),

        groupFull(S('让她去别的工作区'),
          S('选一个工作区，在那边开一条新对话。在那边，她用那个工作区本来的权限和工具，不套家里这套收窄过的工具清单。'),
          !outing
            ? h('p', { className: 'hint' }, '正在读工作区列表……')
            : wsList.length === 0
              ? h('p', { className: 'hint' }, '还没有别的工作区。先在 DSH 里新建一个工作区，再回来这里。')
              : h('div', null,
                  h('div', { className: 'row', style: { alignItems: 'center', gap: '10px' } },
                    h('select', {
                      value: outPick,
                      disabled: outingDisabled || outingBusy,
                      onChange: (e) => setOutingPick(e.target.value),
                    }, ...wsList.map((w) => h('option', { value: w.id }, w.title || w.id))),
                    h('button', {
                      disabled: !outingAck || outingDisabled || outingBusy || !outPick,
                      onClick: doStartOuting,
                    }, outingBusy ? '正在准备……' : S('让她去这个工作区'))),
                  // 复用同一趟（0.6.16，用户 m01613）：这个工作区上次那条对话还在，
                  // 就可以接着做，而不是每趟从白纸开始。
                  outPickRow?.last?.sessionId
                    ? h('label', { style: { display: 'flex', gap: '8px', alignItems: 'flex-start', marginTop: '8px', fontSize: '13px', lineHeight: '1.6' } },
                        h('input', {
                          type: 'checkbox',
                          checked: outingReuse,
                          disabled: outingDisabled || outingBusy,
                          onChange: (e) => setOutingReuse(e.target.checked),
                        }),
                        h('span', null,
                          '接着上次做（回到这个工作区上次那条对话）',
                          h('span', { className: 'hint', style: { display: 'block', margin: '2px 0 0' } },
                            '上次是 ' + new Date(outPickRow.last.startedAt).toLocaleDateString() +
                            ' 去的。不勾就新开一条。')))
                    : null,
                  h('p', { className: 'hint', style: { marginTop: '8px' } },
                    S('出门期间，家里不会定时叫醒她。她在那边写下的当场就先算上；叫她回家时，你可以划掉几条，或者整趟不算。')),
                  h('p', { className: 'hint', style: { marginTop: '8px', fontWeight: 600 } },
                    S('这个选项有副作用：那个工作区的项目笔记、交接记录、记忆文件等凡是你之前调用过以及你的记忆类插件总结过的，会被整份带进她的上下文（可能会导致她知道很多不该、不适合知道的事）。只想让她干活，用上面的工作园区。')),
                  awayNowUI?.kind === 'possession'
                    ? h('p', { className: 'hint' }, S('她正在替人说话，先结束请神，再出门。'))
                    : null)),

        groupFull(S('请神（让她接管一条正在用的对话）'),
          S('把一条对话临时交给她。从你下一句话开始，回你的就是她——是本人灵魂出窍接手回复，工具按照该会话的给，不是人格复制。你点结束时交还，她说过的话仍留在那条对话里。'),
          possessActive
            ? h('div', null,
                h('p', { className: 'hint', style: { margin: 0, fontWeight: 600 } },
                  `现在在这条对话里：${possessActive.title || '还没起名字的对话'}${possessWhere(possessActive.cwd) ? `（${possessWhere(possessActive.cwd)}）` : ''}`),
                // 2026-10-29（用户 m01474）：护栏是这条对话共用的，不区分谁在说话。
                // 2026-10-30（用户 m00650 第三版，并纠正第三版里的两处事实错误）：
                // 「所有对话都不能修改」不成立——只有被接管的这一条会被拦；
                // 「结束请神只能由用户消息覆盖」也不成立——结束只能从界面按钮触发。
                h('p', { className: 'hint', style: { marginTop: '8px' } },
                  S('这段时间护栏是共用的：它分不出谁在打字，所以你在那条对话里也碰不到她家里的东西（屋子、记忆、对话、配置）——调用里带着这些路径的，读和写都会被一起拦下来。只有这条被接管的对话受影响，别的对话照常。回你话的也不再是原来的助手。')),
                h('p', { className: 'hint', style: { marginTop: '6px' } },
                  S('这期间她说过的话会留在上下文里（可能会干扰这条对话的工作任务），结束时系统会补一句「（大肥鱼回去了，这条对话还给你。）」，帮助恢复原来的助手人格。想完全干净，就新开一条对话。')),
                // 回家审查卡（m02241 第⑤条）：两栏并排——左边逐条挑，右边看比对结果再拍板。
                // 和出门那张卡同一套语义：默认全收下，取消勾选 = 那几条跳过；整趟不算 = 全跳过。
                possessEndAsk
                  ? h('div', { style: { display: 'flex', gap: '14px', marginTop: '10px', alignItems: 'flex-start', flexWrap: 'wrap' } },
                      h('div', { style: { flex: '1 1 260px', minWidth: '240px' } },
                        h('p', { className: 'hint', style: { margin: '0 0 4px', fontWeight: 600 } },
                          `这趟${SELF_SHE}新写下的 ${possess?.since?.total ?? 0} 条`),
                        (possess?.since?.items ?? []).length
                          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '240px', overflow: 'auto' } },
                              ...(possess.since.items).map((it) => {
                                const on = !possessDrop.includes(it.id)
                                return h('label', { key: it.id, style: { display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: '13px', lineHeight: '1.6' } },
                                  h('input', {
                                    type: 'checkbox',
                                    checked: on,
                                    disabled: possessBusy,
                                    onChange: (e) => setPossessDrop((prev) => e.target.checked ? prev.filter((x) => x !== it.id) : [...prev, it.id]),
                                  }),
                                  h('span', null,
                                    // pushback 是「她拒绝过 / 推翻过自己的判断」，不是「不想放弃」或「违抗命令」。
                                    it.pushback ? h('strong', { style: { marginRight: '6px' } }, S('（她拒绝过或推翻过的）')) : null,
                                    it.text))
                              }))
                          : h('p', { className: 'hint', style: { margin: 0 } },
                              S('这趟她没写新东西，所以没有可以划掉的。只跟你聊天不算她做的事。'))),
                      h('div', { style: { flex: '1 1 220px', minWidth: '200px' } },
                        h('p', { className: 'hint', style: { margin: '0 0 4px', fontWeight: 600 } }, '记录核对'),
                        h('p', { className: 'hint', style: { margin: '0 0 4px' } }, verifyText(possess?.verify)),
                        h('p', { className: 'hint', style: { margin: '0 0 6px' } },
                          S('默认全算上；左边没勾的会被标成「不算」。她拒绝过或推翻过的会单独标出来——只挑好听的话留下，等于把这趟教坏。') +
                            moreThanListed(possess?.since)),
                        h('div', { className: 'row' },
                          h('button', { disabled: possessBusy, onClick: () => doEndPossess(true, possessDrop) }, '这趟算数'),
                          h('button', { disabled: possessBusy, className: 'ghost', onClick: () => doEndPossess(false, []) }, '整趟不算'),
                          h('button', { disabled: possessBusy, className: 'ghost', onClick: () => { setPossessEndAsk(false); setPossessDrop([]); setPossessMsg('') } }, '先等等'))))
                  : h('div', { className: 'row', style: { marginTop: '8px', alignItems: 'center' } },
                      h('button', {
                        disabled: possessBusy,
                        onClick: () => { setPossessDrop([]); setPossessEndAsk(true) },
                      }, possessBusy ? S('正在让她回去……') : '结束请神'),
                      h('span', { className: 'hint', style: { margin: 0 } }, '点开先核对这趟')))
            : h('div', null,
                h('p', { className: 'hint', style: { margin: 0 } },
                  '只能选现在开着的对话。没打开过的，点击一次之后才会出现在这里。'),
                h('div', { style: { display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' } },
                  h('select', {
                    value: possessTarget,
                    disabled: possessBusy || possessSessions.length === 0,
                    onChange: (e) => setPossessPick(e.target.value),
                  }, ...possessSessions.map((s) => h('option', { value: s.sessionId }, possessName(s)))),
                  h('button', {
                    disabled: !outingAck || possessBusy || !possessTarget,
                    onClick: doStartPossess,
                  }, possessBusy ? '正在接入……' : S('请她上身'))),
                // 2026-10-30（用户 m00650 第三版第 47 条：两处不重复全文，这里缩成一句结论）。
                h('p', { className: 'hint', style: { marginTop: '8px', fontWeight: 600 } },
                  S('注意：接上之后，这条对话的护栏就被她和原来那个共用——分不出谁在打字，所以你在那条对话里也碰不到她家里的东西（屋子、记忆、对话、配置），读和写都会被一起拦下来。只有这条对话受影响，别的对话照常。只能由你结束。'))),
          // 上一次没结算的请神（m02241 第②条）：与出门那趟同一套——摆原因、摆复核按钮。
          // 不给这块，pending 就只剩一句「等复核」，人不知道在等什么。
          (possess?.pendingReview ?? null)
            ? h('div', { style: { marginTop: '10px', padding: '8px', border: '1px solid var(--border, #333)', borderRadius: '8px', fontSize: '13px' } },
                h('p', { style: { margin: '0 0 4px', fontWeight: 600 } }, pendingTitle(possess.pendingReview, 'possess')),
                h('p', { className: 'hint', style: { margin: '0 0 4px' } },
                  `${possess.pendingReview.title || '那条对话'} · ${possess.pendingReview.reason || '对不上'}`),
                h('p', { className: 'hint', style: { margin: '0 0 6px' } },
                  possess.pendingReview.okNow
                    ? reviewNowText(possess.pendingReview) + reviewPlanText(possess.pendingReview)
                    : `人已经回到原来的位置了，${heldText(possess.pendingReview)}把记录恢复成接管前的样子，再来点「核对一次」。`),
                h('div', { className: 'row', style: { alignItems: 'center' } },
                  h('button', { disabled: possessBusy || !possess.pendingReview.okNow, onClick: () => doReviewPossession() }, '核对一次'),
                  possess.pendingReview.okNow ? null : h('span', { className: 'hint', style: { margin: 0 } }, '还没恢复')))
            : null,
          possessMsg ? h('p', { className: 'hint', style: { margin: '8px 0 0' } }, possessMsg) : null))

      // ---- 桥接投递口（2026-11-19，用户 m00805）----
      // 用户要把 QQ/别的 IM 的桥接进来投递消息。宿主内那条 /dsh-fish/say 外部进程
      // 走不通（信任栅栏要 App 的登录 cookie），插件另开了一个只绑回环的口子。
      // 默认关着：端口 0。填了端口保存就当场起，不用重启油。
      async function commitBridgePort(raw) {
        const text = String(raw ?? '').trim()
        if (text === '') return
        const n = Number(text)
        if (!Number.isFinite(n) || n < 0 || n > 65535) return
        if (n === bridgePortSaved.current) return
        try {
          const r = await jpost('/config', { bridge: { port: n } })
          const saved = Number(r?.config?.bridge?.port ?? n)
          bridgePortSaved.current = Number.isFinite(saved) ? saved : n
          setBridgePort(bridgePortSaved.current)
          setBridgeUrlLive(typeof r?.bridge === 'string' ? r.bridge : '')
          flashSaved()
        } catch (e) {
          failSave(e.message)
          try {
            const cfg = await jget('/config')
            const saved = Number(cfg?.config?.bridge?.port ?? bridgePortSaved.current)
            bridgePortSaved.current = Number.isFinite(saved) ? saved : bridgePortSaved.current
            setBridgePort(bridgePortSaved.current)
            setBridgeUrlLive(typeof cfg?.bridge === 'string' ? cfg.bridge : '')
          } catch {
            setBridgePort(bridgePortSaved.current)
          }
        }
      }
      // 不要每敲一位就重开一次桥：先在界面上改，停一下（或失焦收敛）再提交。
      function patchBridge(nextPort) {
        setBridgePort(nextPort)
        if (bridgePortTimer.current) clearTimeout(bridgePortTimer.current)
        bridgePortTimer.current = setTimeout(() => {
          bridgePortTimer.current = null
          commitBridgePort(nextPort)
        }, 600)
      }
      // 桥建会话的目录（1.1.4）：有些桥不写 rpcId / 时区，直接 append 一条 kind:'user'。
      // 只有在这些目录里，插件才把那种来信当桥来信认领并记账；目录之外仍判 unknown。
      async function saveBridgeDirs() {
        const list = String(bridgeDirsText || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 20)
        try {
          const r = await jpost('/config', { bridge: { dirs: list } })
          const saved = Array.isArray(r?.config?.bridge?.dirs) ? r.config.bridge.dirs.map(String) : list
          setBridgeDirsText(saved.join('\n'))
          flashSaved()
        } catch (e) {
          failSave(e.message)
        }
      }
      // 一键把提示里那条会话的目录填进输入框（不直接存，让用户确认后点保存）。
      const addBridgeDir = (dir) => {
        const d = String(dir || '').trim()
        if (!d) return
        const list = String(bridgeDirsText || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
        if (!list.some((x) => x.toLowerCase() === d.toLowerCase())) list.push(d)
        setBridgeDirsText(list.slice(0, 20).join('\n'))
      }
      const unclaimedBox = (Array.isArray(unclaimed) && unclaimed.length)
        ? h('details', {
          style: {
            marginTop: '10px', padding: '8px 10px', borderRadius: '8px',
            border: '1px solid var(--warn-border, #8a6d3b)', background: 'var(--warn-bg, rgba(138,109,59,.12))',
            fontSize: '12.5px', lineHeight: '1.8',
          },
        },
        h('summary', { style: { fontWeight: 600, cursor: 'pointer' } },
          S(`有 ${unclaimed.length} 条会话在说话，却没被认成她的（点开看）`)),
        h('div', { style: { marginTop: '6px' } },
          ...unclaimed.map((x) => {
            // 2026-12-08（用户 m10762）：标题为主，session id 只作附注；
            // 目录不再当正文列出来，只放在按钮的 title 里，点一下才填。
            const title = String(x.title || '').trim() || '未命名对话'
            const sid = String(x.sessionId || '')
            return h('div', {
              key: sid,
              style: { padding: '6px 0', borderTop: '1px solid rgba(138,109,59,.18)' },
            },
            h('div', { style: { color: 'var(--fg, #ddd)' } }, S(title)),
            h('div', { className: 'dim', style: { fontFamily: 'monospace', fontSize: '11.5px' }, title: sid },
              `session ${sid.slice(0, 16)}${sid.length > 16 ? '…' : ''}`),
            x.cwd
              ? h('button', {
                style: { padding: '0 6px', fontSize: '12px', marginTop: '2px' },
                title: x.cwd,
                onClick: () => addBridgeDir(x.cwd),
              }, '填入目录')
              : null)
          })),
        h('div', { className: 'hint', style: { margin: '4px 0 0' } },
          S('如果是桥，把它的目录填到下面再保存；如果不是桥（比如你别的工具开的会话），可以不管。')),
        )
        : null

      // ---- 群聊场景隐私保护（2026-12-04，用户 m01166）----
      // 接上桥之后她就可能出现在群里，而她还记得你们俩私下说过什么。
      // 两颗开关，都是布尔、不用填东西：判定按**这一轮从哪来**走，桥递消息时已经带了场次。
      // 上面那颗默认没配过（服务端 privacyAuto 为真时界面就是亮着的，那是「接上桥了，替你打开」）；
      // 一点就把结果写成 true/false，从此听你的、不再自动。
      async function patchPrivacy(patch) {
        const before = [privShared, privOnlyGroup]
        if ('sharedSession' in patch) setPrivShared(patch.sharedSession)
        if ('hideOnlyInGroup' in patch) setPrivOnlyGroup(patch.hideOnlyInGroup)
        try {
          await jpost('/config', { privacy: patch })
          flashSaved()
        } catch (e) {
          failSave(e.message)
          try {
            const cfg = await jget('/config')
            const pv = cfg?.config?.privacy
            setPrivShared(pv && typeof pv === 'object'
              ? (pv.sharedSession === true ? true : pv.sharedSession === false ? false : null)
              : null)
            setPrivOnlyGroup(pv?.hideOnlyInGroup === true)
          } catch {
            setPrivShared(before[0])
            setPrivOnlyGroup(before[1])
          }
        }
      }
      const privOn = privShared ?? privAuto === true
      const privacyLabelOn = h('label', { style: { display: 'flex', gap: '8px', alignItems: 'flex-start', margin: '4px 0 10px' } },
        h('input', {
          type: 'checkbox',
          checked: privOn,
          onChange: (e) => patchPrivacy({ sharedSession: e.target.checked }),
          style: { marginTop: '3px', flex: 'none' },
        }),
        h('span', null,
          h('div', null, '打开保护'),
          h('div', { className: 'dim', style: { fontSize: '12px', lineHeight: '1.7', marginTop: '2px' } },
            privShared === null
              ? (privAuto ? '现在替你开着（检测到你在接桥）。点一下就由你说了算。' : '还没接桥，所以先关着；接上桥会自动打开。')
              : '由你定着：关着就是关着，接上桥也不会自己打开。')))

      const privacyLabelGroup = h('label', {
        style: {
          display: 'flex', gap: '8px', alignItems: 'flex-start',
          opacity: privOn ? 1 : 0.55,
        },
      },
      h('input', {
        type: 'checkbox',
        checked: privOnlyGroup,
        disabled: !privOn,
        onChange: (e) => patchPrivacy({ hideOnlyInGroup: e.target.checked }),
        style: { marginTop: '3px', flex: 'none' },
      }),
      h('span', null,
        h('div', null, '只在群里有人时藏'),
        h('div', { className: 'dim', style: { fontSize: '12px', lineHeight: '1.7', marginTop: '2px' } },
          S('关着（默认）= 保守：私聊轮也不提，最稳。打开只有群消息那几轮才藏——你一个人在电脑前跟她说话时，她照常提起你们以前说过什么。需要上面那颗开着。'))))

      // ---- 桥接兼容（2026-11-19 用户 m00805；2026-12-06 用户 m02430 并卡改名）----
      // 原来三块各占一张卡：投递口、桥建会话目录、群聊隐私。它们只在「接了桥」这一件事下才成立，
      // 分开摆时中间夹着别的设置，读起来像三个互不相干的功能——并成一张，标题也改成一眼能看出是给桥用的。
      // 变量名避开 03-widgets-header.js 里那张「宿主兼容」的 compatCard。
      const bridgeCompatCard = group(S('桥接兼容'),
        S('接外面那些桥（QQ 群、别的 IM）时看这一张：投递口、桥自己建的会话、多人场景里的隐私。不接桥的话，三块都可以不管。'),
        h('h4', { style: { margin: '12px 0 4px', fontSize: '13.5px' } }, S('本机投递口')),
        h('p', { className: 'hint', style: { margin: '0 0 8px', lineHeight: '1.7' } },
          S('外面的桥要往她这儿投递消息时走这条。宿主里那条 /dsh-fish/say 只有 App 自己打得到，外面的程序一律 401，所以单独开了这个口子——只绑 127.0.0.1，只认 /say 与 /whoami 两条路，浏览器里的网页发不过来。')),
        Num({
          label: '端口',
          value: bridgePort,
          onChange: (v) => patchBridge(v),
          min: 0, max: 65535, unit: '',
          hint: bridgePort > 0
            ? (bridgeUrlLive
              ? `现在开着：${bridgeUrlLive}/whoami（GET，看它在不在）·${bridgeUrlLive}/say（POST，投递一句话）`
              : `端口 ${bridgePort} 还没确认起来——可能被别的程序占了，或还在启动；换一个试试。`)
            : '0 = 不开。填一个没人用的端口（比如 17888）就开；只有本机连得进来。',
        }),
        bridgePort > 0
          ? h('p', { className: 'hint', style: { margin: 0 } },
            '投递的写法：POST JSON 到 /say，正文 {"text":"要说的话"}；可选 scene、channel、room、speaker、speakerId、guest、owner、image。'
            + '不传 scene 就是私聊、进家里那条会话。')
          : null,
        h('div', { style: { marginTop: '12px' } },
          unclaimedBox,
          h('h4', { style: { margin: '12px 0 4px', fontSize: '13.5px' } }, S('桥建会话的目录')),
          h('div', { className: 'dim', style: { fontSize: '12px', marginBottom: '6px', lineHeight: '1.7' } },
            S('有些桥会在自己的目录里开会话，再把消息直接写进去——不经过宿主 prompt，也没有时区、没有 rpcId。把那个目录写在这里，插件才会把它认成桥的会话：认领、涨轮、写她的回复。一行一个，最多 20 条；改完重启 DSH 生效。留空 = 不认。')),
          h('textarea', {
            value: bridgeDirsText,
            rows: 3,
            placeholder: 'D:\\path\\to\\bridge-workspace',
            style: { width: '100%', boxSizing: 'border-box', fontFamily: 'inherit', fontSize: '12.5px' },
            onChange: (e) => setBridgeDirsText(e.target.value),
          }),
          h('div', { className: 'row', style: { gap: '8px', marginTop: '6px' } },
            h('button', { onClick: saveBridgeDirs }, '保存目录')),
          h('details', { style: { marginTop: '10px' } },
            h('summary', { style: { cursor: 'pointer', fontSize: '12.5px' } },
              S('为什么要填这个？什么时候需要填、什么时候不用？')),
            h('div', { className: 'dim', style: { fontSize: '12px', lineHeight: '1.9', marginTop: '6px' } },
              h('p', { style: { margin: '0 0 6px' } }, S('1.0.8 起，插件改成按「会话 id」认她，不再按「会话开在哪个目录」认。以前按目录认，你把普通会话开在她家目录里也会被当成她，工具被收窄成「这件事我做不了」——1.0.6 的误伤就是这么来的。改成按 id 之后普通会话安全了；代价是：桥自己建的会话 id 不在册，需要你（或桥）明确指认一次。')),
              h('p', { style: { margin: '0 0 6px' } }, S('需要填：桥自己建 DSH 会话，而且会话目录不是她家（~/.dsh-fish/home）。第三方 QQ / IM 桥常是这种。页面上方出现「有会话在说话，却没被认成她的」时，也看这里。')),
              h('p', { style: { margin: '0 0 6px' } }, S('不用填：桥走 POST /say 投递；桥复用了她原来那条会话；桥把会话建在她家目录里（1.1.4 起这种自动认，不必配）；你根本没接桥。')),
              h('p', { style: { margin: 0 } }, S('不填会怎样：身份段可能还挂着、她也照常回，但对方的话不进记忆、轮数不涨、冷落钟照涨——久了会变成「她以为你很久没来」。已经断掉的那些天不会补记，填好之后从新消息开始恢复。'))))),
        h('h4', { style: { margin: '14px 0 4px', fontSize: '13.5px' } }, S('群聊场景隐私保护')),
        h('p', { className: 'hint', style: { margin: '0 0 8px', lineHeight: '1.7' } },
          S('桥接到多人场景时，打开开关后她将不会在群聊场景下透露私聊的任何内容。')),
        privacyLabelOn,
        privacyLabelGroup)

      // 一次性提示（1.1.4）：点「知道了」先本地收起，再记到 notice-seen.json。
      const dismissNotice = async (id) => {
        setNotices((prev) => (Array.isArray(prev) ? prev.filter((n) => n.id !== id) : prev))
        try { await jpost('/notices', { id }) } catch { /* 存不上就下次再提示，界面先收起 */ }
      }
      const noticeBanner = (Array.isArray(notices) && notices.length)
        ? h('div', {
          style: {
            marginBottom: '12px', padding: '10px 12px', borderRadius: '8px',
            border: '1px solid var(--warn-border, #8a6d3b)', background: 'var(--warn-bg, rgba(138,109,59,.12))',
            fontSize: '12.5px', lineHeight: '1.8',
          },
        },
        ...notices.slice(0, 2).map((n) => h('div', { key: n.id },
          h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, S(n.title)),
          ...n.body.map((t, i) => h('p', { key: i, style: { margin: '0 0 6px' } }, S(t))),
          h('button', { style: { marginTop: '2px' }, onClick: () => dismissNotice(n.id) }, '知道了'))))
        : null
      // ---- 第三方推荐插件（2026-12-06，用户 m02430）----
      // 同组织里另外三件东西：都不是"给她加人格"，是各自替她补一块能力。
      // 链接沿用本页既有的做法（新标签 + noopener）：宿主换了窗口策略时，外部链接比内链好排查。
      // 2026-12-06：用户点名的是 trillion-context / fish-bridge / VR 三件；组织里没有 fish-bridge 这个仓，
      // 最接近的姊妹仓是 fish-sessionless（桥与应用那条线），先按它写，名字等用户确认再改。
      const siblingPlugins = [
        {
          name: 'trillion-context',
          url: 'https://github.com/mochi-fish/trillion-context',
          what: S('陪伴向上下文管理：越过水位只催她自己折、不代写；中文原话检索，旧话补上相对日期。'),
        },
        {
          name: 'fish-bridge',
          url: 'https://github.com/mochi-fish/fish-sessionless/tree/main/packages/fish-bridge',
          what: S('把 QQ、群里的话都送进她同一条会话，标清是谁说的，用工具前替她把一道关。'),
        },
        {
          name: 'vrc-body',
          url: 'https://github.com/mochi-fish/vrc-body',
          what: S('借你开着的桌面 VRChat，用 OSC 驱动 avatar 的身体，在头顶聊天框里跟她说话。'),
        },
      ]
      const siblingRow = (x) => h('a', {
        key: x.name,
        href: x.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        className: 'ghlink',
        title: `打开 ${x.url}`,
        style: {
          display: 'block', padding: '10px 12px', marginBottom: '8px', borderRadius: '8px',
          border: '0.5px solid var(--dsw-alias-border-l2)', textDecoration: 'none', color: 'inherit',
        },
      },
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline', flexWrap: 'wrap' } },
        h('span', { style: { fontWeight: 600, fontSize: '13.5px' } }, x.name),
        h('span', { className: 'dim', style: { fontSize: '12px' } }, 'GitHub ↗')),
      h('div', { className: 'dim', style: { fontSize: '12.5px', lineHeight: '1.7', marginTop: '3px' } },
        x.what))

      const recommendCard = group(S('第三方推荐插件'),
        S('同组织的姊妹项目，各管一件事；装不装都不影响她现在这样。'),
        ...siblingPlugins.map(siblingRow))

      // 这三条是给「工具」这张表做注解的（2026-12-07 用户 m02625）：摆到桥接卡后面时
      // 已经离表太远，解释作用就没了；贴着表放，人刚想“为什么只放这几个”就能读到。
      const whyToolsCard = group('为什么默认只放这几个',
        null,
        h('ul', { style: { margin: 0, paddingLeft: '18px', fontSize: '13px', lineHeight: '1.9', opacity: 0.85 } },
          h('li', null, S('每个工具的定义都占她每轮的上下文。')),
          h('li', null, '工具越多，越容易顺手去做，而不是先想要不要做。'),
          h('li', null, '有些工具会真的动到外面：发消息、下文件、跑命令。')))

      const envPage = h('div', { className: 'page' },
        toolsCard,
        whyToolsCard,
        // ---- 桥接兼容（2026-11-19 用户 m00805；2026-12-06 用户 m02430 三块并成一张卡、改名）----
        // 投递口与桥建会话目录、群聊隐私是同一件事的三面：只有接了桥才会用上，
        // 分三张卡摆时中间夹着别的设置，读起来像三个功能。端口存进 config.bridge.port，
        // /config 的保存分支会当场起/停，不用重启。
        bridgeCompatCard,
        recommendCard,
        aboutCard,
        )




      // ---------------------------- 数据 ----------------------------
      // 用户 m03440：原来的「危险」页改名「数据」。数据文件夹、每日报告、
      // 运行日志、重置本来就是一套动作——备份、搬走、出事把现场交出去、重开一局。
      // 界面上不出现绝对路径（那是他本机的用户名和盘符）。
      // 备份不是「复制路径」：一个真会动文件的动作，单独摆一张卡，
      // 免得用户把「复制数据文件夹路径」当成备份（那是两回事）。
      async function backupNow() {
        setBackupBusy(true)
        setBackupMsg('正在打包……')
        try {
          const b = await jget('/backup')
          const name = b.fileName || '大肥鱼-备份.json'
          const url = URL.createObjectURL(new Blob([JSON.stringify(b)], { type: 'application/json' }))
          const a = document.createElement('a')
          a.href = url
          a.download = name
          // 2026-12-18（审计 3F G24-12）：Firefox 只点不在文档里的 <a> 不会下载，要先挂上再点、点完摘掉。
          document.body.appendChild(a)
          a.click()
          a.remove()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
          // skipped 只有真没装进去的文件，每条自带原因（超限、读不到……），报真实个数、列出名字：
          // 0.9.5 只列前 3 条再写「等」，owner.json、state.json 这种要紧的会被盖住。
          const skipped = Array.isArray(b.skipped) ? b.skipped : []
          const unlisted = Math.max(0, Number(b.skippedUnlisted) || 0)
          const missingCount = skipped.length + unlisted
          // 照规矩不带的目录在 excluded 里。顶层的 logs/、backups/ 卡片上已经写了「不含运行日志和旧备份」；
          // 可目录名在哪一层都认，她房间里叫 backups、node_modules 的文件夹也没带，这些要单独说，不能不声不响。
          const CARD_SAYS = ['logs/', 'backups/', 'dsh-fish-backups/']
          const quiet = (Array.isArray(b.excluded) ? b.excluded : []).filter((x) => typeof x === 'string' && !CARD_SAYS.includes(x))
          // 事件流不设上限，包可能比「从备份恢复」一次能收的大。导出时就说，不要等到恢复那天。
          const tooBig = b.fitsRestore === false
          setBackupMsg(
            `已导出「${name}」：${b.files?.length ?? 0} 个文件，约 ${Math.max(1, Math.round((b.bytes || 0) / 1024))}KB。`
            + (missingCount ? `有 ${missingCount} 个文件没打进包，恢复出来也不会有：${missingText(skipped, skipped.length, unlisted)}。` : '')
            + (quiet.length ? `另外，叫 logs、backups、node_modules 这类名字的文件夹照规矩不打包，这次没带：${quiet.slice(0, 10).join('、')}${quiet.length > 10 ? `，还有 ${quiet.length - 10} 个` : ''}。` : '')
            + (tooBig
              ? `这份包有 ${mbText(b.restoreBytes)}，「从备份恢复」一次最多收 ${mbText(b.restoreLimit)}，用它装不回去。换机器的话，直接把数据文件夹整个复制过去。`
              : ''),
          )
        } catch (e) {
          setBackupMsg(`备份失败：${e.message}`)
        } finally {
          setBackupBusy(false)
        }
      }

      // ---- 自动备份（2026-11-14，用户 m00002）----
      // 手动那颗是「下载一份带走」，这一层是「自己按时存一份在本地」——
      // 用同一个 collectBackup，所以存出来的东西能直接被「从备份恢复」吃回去。
      const refreshAuto = () => jget('/backup/auto').then(setAutoState).catch(() => {})
      async function patchBackup(patch, setLocal) {
        const before = { enabled: backupOn, everyDays: backupEvery, keep: backupKeep }
        if (setLocal) setLocal()
        try {
          await jpost('/config', { backup: patch })
          flashSaved()
          await refreshAuto()
        } catch (e) {
          failSave(e.message)
          // 存不进去就以盘上的为准回滚。不要用闭包里的旧值：连点两下时，第二次失败
          // 会把第一次成功的改动也一起抹回界面上（PR #142 审查发现的）。
          try {
            const cfg = await jget('/config')
            const b = cfg?.backup
            if (b) {
              setBackupOn(b.enabled !== false)
              setBackupEvery(Number(b.everyDays ?? 1))
              setBackupKeep(Number(b.keep ?? 2))
              const scope = {
                coreOnly: b.coreOnly === true,
                extras: Array.isArray(b.extras) ? b.extras : [],
              }
              backupScopeRef.current = scope
              setBackupScope(scope)
              setBackupSkipAttachments(b.skipAttachments !== false)
              setBackupSecrets(b.withSecrets === true)
            }
          } catch {
            setBackupOn(before.enabled)
            setBackupEvery(before.everyDays)
            setBackupKeep(before.keep)
            setBackupScope(backupScopeRef.current)
          }
        }
      }
      async function generateHistoryBackup() {
        setBackupBusy(true)
        setAutoBackupResult('正在生成历史备份……')
        try {
          const result = await jpost('/backup/auto', {})
          await refreshAuto()
          setAutoBackupResult('已生成「' + result.name + '」。')
        } catch (e) {
          setAutoBackupResult('备份失败：' + e.message)
        } finally {
          setBackupBusy(false)
        }
      }

      // ---- 云端备份（2026-11-14，用户 m01090）----
      // 本地那一份永远先存；这一层只负责「云端备份」。所以这里的失败从不影响本地。
      // 目标和开关都走 patchGroup('cloud', …) 单独提交，不进 buildConfig 那张整表。
      // 2026-11-14 用户反馈「刷新状态点了没变化」：原来只是重新拉一次、把同样的字重新写一遍，
      // 看上去当然没反应。现在刷完一定回一句「刷过了 + 当时看到什么 + 几点刷的」，
      // 哪怕状态一模一样，时间戳也会变——点了有没有生效是眼睛能确认的。
      const refreshCloud = async (say) => {
        try {
          // 列表刷新过就把「等第二下」的那颗复原：目标可能已经被删掉/换过，
          // 留着旧 id 会让下一行的「真的删掉」莫名其妙地亮着。
          setCloudDelConfirm('')
          // 目标可能已经被删掉/换过，展开的那一块也要跟着收起来（否则会在下一行莫名出现）。
          setCloudManage('')
          const st = await jget('/cloud')
          setCloudState(st)
          if (say) {
            const ts = new Date().toLocaleTimeString()
            const n = (st?.targets ?? []).filter((t) => t.ready && t.enabled).length
            const head = st?.enabled === false
              ? '刷过了：云端备份是关着的'
              : (n ? `刷过了：${n} 个地方在用` : '刷过了：没有一个地方在用')
            const tail = st?.lastName ? `，上次送上去的是 ${st.lastName}` : '，还没送过'
            const due = st?.enabled === false ? '' : (st?.due ? `。${st.dueWhy}，到点会送` : `。${st.dueWhy || '还没到点'}`)
            setCloudMsg(`${head}${tail}${due}（${ts}）`)
          }
          return st
        } catch (e) {
          if (say) setCloudMsg(`没刷成：${e.message}`)
          return null
        }
      }
      // 2026-11-14（用户反馈「点往云端送，点不开」）：原来把 setLocal 当成失败回调传进来，
      // 于是成功时谁也没去改 cloudOn——开关看起来纹丝不动。这里改成和 patchBackup 一样：
      // 先乐观地改界面，存不进去再退回盘上的值。
      async function patchCloud(patch, setLocal) {
        const before = { enabled: cloudOn, everyDays: cloudEvery, keep: cloudKeep, encrypt: cloudEncrypt, latestUp: cloudLatestUp }
        if (typeof setLocal === 'function') setLocal()
        try {
          await jpost('/config', { cloud: patch })
          flashSaved()
          await refreshCloud()
        } catch (e) {
          failSave(e.message)
          try {
            const cfg = await jget('/config')
            const cl = cfg?.config?.cloud
            if (cl && typeof cl === 'object') {
              setCloudOn(cl.enabled === true)
              setCloudEvery(Number(cl.everyDays ?? 1))
              setCloudKeep(Number(cl.keep ?? 3))
              setCloudEncrypt(cl.encrypt !== false)
              setCloudLatestUp(cl.latestUp === true)
            } else {
              throw new Error('no cloud config')
            }
          } catch {
            setCloudOn(before.enabled)
            setCloudEvery(before.everyDays)
            setCloudKeep(before.keep)
            setCloudEncrypt(before.encrypt)
            setCloudLatestUp(before.latestUp)
          }
        }
      }
      // 打开「往云端送」之前先把「送到哪儿」检查一遍。没有可用目标时不开，并且当场说清楚
      // 该去哪儿配——否则用户只看到开关回弹，不知道是缺东西。
      //
      // 2026-11-14 用户反馈「关了之后点不开」：这句话原来写进卡片最底下那句 cloudMsg，
      // 而云端这一层很长，开关在顶部、回话在底部——点了看起来就是纹丝不动。现在单独一个
      // cloudGate，贴着开关显示。另外「关掉再开」还要多查一种：目标都在，但都被「先停一停」关了。
      function toggleCloudOn(v) {
        if (v) {
          if (!cloudState) {
            setCloudGate('云端状态还没读到。等一秒再点；总也读不到就点下面「刷新状态」看看接口通不通。')
            return
          }
          const ts = cloudState.targets ?? []
          if (!ts.length) {
            setCloudGate('还没有云端存储方式。先在下面「送到哪儿」加一个地方——「一个文件夹」最快，零注册：指一个目录，它正好是网盘客户端的同步目录就行。加好了这里就能打开。')
            return
          }
          const ready = ts.filter((t) => t.ready)
          if (!ready.length) {
            setCloudGate('下面列出的地方都还没填完。看它后面那句「还差：…」，点那一行的「管理这一处」→「改这里的设置」补齐，再回来打开。')
            return
          }
          if (!ready.some((t) => t.enabled)) {
            setCloudGate('有能用的地方，但都被「先停一停」关掉了。至少让一个回到「继续往这儿送」，这个总开关才打得开。')
            return
          }
        }
        setCloudGate('')
        patchCloud({ enabled: v }, () => { setCloudOn(v); setCloudMsg('') })
      }
      // 目标的增删改：走 /cloud/target 单独一条路由，不走整表提交。
      // 原因是密码类字段界面不回显，交上去是空串——整表提交会把已填好的令牌抹掉。
      async function saveTarget(draft, msg) {
        setCloudBusy(true)
        try {
          await jpost('/cloud/target', { target: draft })
          await refreshCloud()
          setCloudDraft(null)
          if (msg) setCloudMsg(msg)
        } catch (e) {
          setCloudMsg(`没存下来：${e.message}`)
        } finally {
          setCloudBusy(false)
        }
      }
      async function removeTarget(id) {
        setCloudBusy(true)
        try {
          await jpost('/cloud/target', { remove: id })
          await refreshCloud()
          setCloudMsg('删掉了。那个地方已经传上去的那几份不会自己消失，要清得去那边删。')
        } catch (e) {
          setCloudMsg(`没删成：${e.message}`)
        } finally {
          setCloudBusy(false)
        }
      }
      function targetDraftOf(kind) {
        const blank = { id: '', kind, name: '', enabled: true }
        for (const f of (cloudState?.kinds ?? []).find((k) => k.kind === kind)?.fields ?? []) {
          blank[f.key] = f.type === 'bool' ? Boolean(f.dflt) : (f.type === 'num' ? (f.dflt ?? 0) : '')
        }
        return blank
      }
      async function testCloudTarget(draft) {
        setCloudBusy(true)
        setCloudMsg('正在试……')
        try {
          const r = await jpost('/cloud/target/test', { id: draft?.id ?? '', target: draft })
          // 用户 m03310：通了之后要详细说清测到了什么、测不到什么。
          // 驱动那边每个 probe 都写好了这一句，原样端上来；只有它没写时才用保底话术。
          const where = r?.where ? `（${r.where}）` : ''
          setCloudMsg(r?.note ? `测过了${where}：${r.note}` : `测过了${where}，这一步是通的。`)
        } catch (e) {
          // 400 / 404 这种不是「没通」，是「还没配完 / 填错了」。原样把后端那句话端上来。
          setCloudMsg(`没通：${e.message}`)
        } finally {
          setCloudBusy(false)
        }
      }
      async function cloudNow() {
        setCloudBusy(true)
        setCloudMsg('正在往每个地方送……')
        try {
          const r = await jpost('/cloud/now', {})
          const ok = (r.results ?? []).filter((x) => x.ok).length
          const bad = (r.results ?? []).filter((x) => !x.ok)
          setCloudMsg(`送出去了：${r.name || '这一份'}，成功 ${ok} 个地方。`
            + (bad.length ? `没送成的：${bad.map((x) => `${x.name}（${x.why || '不知道什么原因'}）`).join('；')}。会自己重试。` : ''))
          await refreshCloud()
        } catch (e) {
          setCloudMsg(`没能送出去：${e.message}`)
        } finally {
          setCloudBusy(false)
        }
      }
      async function setCloudPassword() {
        const pass = String(cloudPass || '')
        setCloudBusy(true)
        try {
          const r = await jpost('/cloud/pass', { pass })
          setCloudPass('')
          setCloudMsg(r?.cleared ? (r.why || '口令清掉了。') : '口令设好了。它只存在这台机器上，不进任何备份。')
          await refreshCloud()
        } catch (e) {
          setCloudMsg(`口令没设成：${e.message}`)
        } finally {
          setCloudBusy(false)
        }
      }
      // 云上现在有哪些份。灾后换台机器、本机是空的时候，只剩这条路能数得清。
      async function viewCloudRemote(t) {
        setCloudBusy(true)
        setCloudRemoteLoading(t.id)
        setCloudMsg('正在问那边有哪些份……')
        try {
          const r = await jget(`/cloud/remote?id=${encodeURIComponent(t.id)}`)
          setCloudRemote({ target: t, items: r.items ?? [] })
          setCloudMsg(r.items?.length ? `那边有 ${r.items.length} 份。` : '那边还没有我们传上去的份。')
        } catch (e) {
          setCloudMsg(`数不回来：${e.message}`)
        } finally {
          setCloudBusy(false)
          setCloudRemoteLoading('')
        }
      }
      // 从云上取回来恢复：先取、再解（加密的话），最后走和「从备份恢复」同一条路。
      async function restoreFromCloud(t, name, skipBad) {
        setCloudBusy(true)
        setCloudMsg(skipBad ? '正在跳过碎字文件继续恢复……' : '正在从云上取回这一份……')
        setRestoreBad(null)
        try {
          const r = await jpost('/cloud/restore', {
            id: t.id,
            name,
            pass: String(cloudPass || ''),
            ...(skipBad ? { skipBad: true } : {}),
          })
          setCloudMsg('')
          setBackupMsg('')
          await viewRestoreResult(r)
          await refreshCloud()
        } catch (e) {
          const p = e && e.payload
          if (p && p.needDecision) {
            setRestoreBad({
              cloud: { target: t, name },
              files: Array.isArray(p.badFiles) ? p.badFiles : [],
              count: Math.max(Number(p.badCount) || 0, Array.isArray(p.badFiles) ? p.badFiles.length : 0),
            })
            setCloudMsg('')
            setBackupMsg('')
          } else {
            setCloudMsg(`取不回来：${e.message}`)
          }
        } finally {
          setCloudBusy(false)
        }
      }
      // 只下载、不恢复：解密之后落成一份普通的 .json 放进 backups/，
      // 这样「从云上取回来」和「从本地文件恢复」是同一种东西，用户不必理解 .enc。
      // 2026-11-14 用户 m03579：原来是只有「直接恢复」，没有「先拿下来」这条路。
      async function downloadFromCloud(t, name) {
        setCloudBusy(true)
        setCloudMsg('正在把那一份取下来……')
        try {
          const r = await jpost('/cloud/download', { id: t.id, name, pass: String(cloudPass || '') })
          setCloudMsg(`取下来了：${r.name}（${Math.max(1, Math.round((r.bytes || 0) / 1024))}KB），已经放进备份文件夹。${r.encrypted ? '在云上是加密的，取下来时用一个口令解开过了，所以这份是普通 json。' : ''}`)
          await refreshCloud()
          await refreshAuto()
        } catch (e) {
          setCloudMsg(`取不下来：${e.message}`)
        } finally {
          setCloudBusy(false)
        }
      }


      // 恢复成功之后那句回执：两条路（从本地文件、从云上取）共用同一套话，
      // 不然同一件事在两处慢慢说岔，用户会以为是两回事。
      function restoreReceipt(r) {
        const missing = Array.isArray(r.skipped) ? r.skipped : []
        const unlisted = Math.max(0, Number(r.skippedUnlisted) || 0)
        const missingCount = Math.max(Number(r.skippedCount) || 0, missing.length + unlisted)
        const badSkipped = Array.isArray(r.skippedBad) ? r.skippedBad : []
        return `已恢复 ${r.restored} 个文件。${r.quarantined ? `旧档整体封存在「${r.quarantined}」，没有删。` : ''}`
          + (badSkipped.length ? `按你说的，${badSkipped.length} 个碎字文件跳过了、没写回去：${someOf(badSkipped, badSkipped.length)}。` : '')
          + (missingCount ? `这份包导出时有 ${missingCount} 个文件没打进去，这次也没有恢复出来：${missingText(missing, missingCount - unlisted, unlisted)}。` : '')
          + S('重启 DSH 之后她才是这份档的样子。')
      }
      async function viewRestoreResult(r) {
        setBackupMsg(restoreReceipt(r))
      }

      // 这中间旧档、新档一个都没动（见 lib/backup.js 的 restoreBackup）。
      async function pushRestore(obj, skipBad) {
        setBackupBusy(true)
        setBackupMsg(skipBad ? '正在跳过那些文件继续恢复……' : '正在恢复……')
        setRestoreBad(null)
        try {
          const r = await jpost('/backup/restore' + (skipBad ? '?skipBad=1' : ''), obj)
          // 导出时就没打进包的文件，恢复出来也没有。照报成功会让人以为全回来了。
          // skipped 最多带前 200 条，个数以 skippedCount 为准。
          setBackupMsg(restoreReceipt(r))
        } catch (e) {
          const p = e && e.payload
          if (p && p.needDecision) {
            // 点名：哪个文件坏了，先让人看见，再问跳不跳。
            setRestoreBad({
              obj,
              files: Array.isArray(p.badFiles) ? p.badFiles : [],
              count: Math.max(Number(p.badCount) || 0, Array.isArray(p.badFiles) ? p.badFiles.length : 0),
            })
            setBackupMsg('')
          } else {
            setBackupMsg(`恢复失败：${e.message}`)
          }
        } finally {
          setBackupBusy(false)
        }
      }

      // 加密过的那份（`.json.enc`）：把原始字节直接交给后端解，前端不碰口令逻辑。
      // 为什么不先在本机解：解密要 node:crypto + 那份口令，客户端里一样都没有。
      async function pushRestoreEnc(buffer, skipBad) {
        setBackupBusy(true)
        setBackupMsg(skipBad ? '正在跳过那些文件继续恢复……' : '正在解开这份加密的备份……')
        setRestoreBad(null)
        try {
          const r = await hostFetch(API + '/backup/restore/enc' + (skipBad ? '?skipBad=1' : ''), {
            method: 'POST',
            // 口令可能含中文/符号，头里只能放 ASCII，所以编码一下；后端 decodeURIComponent 回来。
            headers: {
              'content-type': 'application/octet-stream',
              accept: 'application/json',
              ...(String(cloudPass || '').trim() ? { 'x-fish-pass': encodeURIComponent(String(cloudPass).trim()) } : {}),
            },
            body: buffer,
          })
          const j = await r.json().catch(() => ({}))
          if (!r.ok) {
            throw hostHttpError(r, j)
          }
          setBackupMsg(restoreReceipt(j))
        } catch (e) {
          const p = e && e.payload
          if (p && p.needDecision) {
            setRestoreBad({
              obj: { __enc: true, buffer, skipBad },
              files: Array.isArray(p.badFiles) ? p.badFiles : [],
              count: Math.max(Number(p.badCount) || 0, Array.isArray(p.badFiles) ? p.badFiles.length : 0),
            })
            setBackupMsg('')
          } else if (/解不开|口令/.test(String(e.message))) {
            // 换台机器恢复时，这台机器上根本没有 cloud-key.txt，所以要人把口令给一次。
            // 不去弹 window.prompt：宿主里不一定有，而且焦点会被抢走。
            setBackupMsg('这份是加密的，但这台机器上没有对得上的口令，打不开。展开下面的「云端备份」，在「加密口令」那个输入框里粘上当时设的口令（提示会显示成指纹，不显示原文），再点一次「从备份恢复」就行。口令是真找不回来的——当时存在原来那台机器的数据文件夹里，叫 cloud-key.txt。')
          } else {
            setBackupMsg(`恢复失败：${e.message}`)
          }
        } finally {
          setBackupBusy(false)
        }
      }

      function restoreFromFile() {
        const el = document.createElement('input')
        el.type = 'file'
        // 2026-11-14 用户 m03709：原来只认 .json，网盘下载回来的 .json.enc 在文件对话框里
        // 根本看不见（不是灰的，是压根不列出来），人只会以为「选项里没有这个文件」。
        // 改成什么文件都能选——是不是备份由我们自己看内容判断，不该让文件对话框替我们筛。
        el.accept = ''
        el.onchange = async () => {
          const f = el.files && el.files[0]
          if (!f) return
          // 先看头 8 个字节：我们的加密包以 'DSHFISH1' 开头。
          // 不能只看扩展名——用户在网盘里改过名、或者下载工具加了后缀，扩展名靠不住。
          let head = null
          try {
            head = new Uint8Array(await f.slice(0, 8).arrayBuffer())
          } catch { head = null }
          const magic = head && head.length === 8 ? String.fromCharCode(...head) : ''
          if (magic === 'DSHFISH1') {
            let buf = null
            try {
              buf = await f.arrayBuffer()
            } catch (e) {
              setBackupMsg(`恢复失败：这个文件读不出来（${e.message}）。`)
              return
            }
            await pushRestoreEnc(buf, false)
            return
          }
          let obj = null
          try {
            const text = await f.text()
            try { obj = JSON.parse(text) } catch { throw new Error('这个文件不是 json，也不像加密过的备份（开头不是 DSHFISH1）。') }
          } catch (e) {
            setBackupMsg(`恢复失败：${e.message}`)
            return
          }
          await pushRestore(obj, false)
        }
        el.click()
      }

      // ---- 迁移工作区（2026-10-28，用户 m06510）----
      // 用户要的是：点一个按钮 → 选文件夹 → 全搬过去。
      // 文件夹选择优先用桌面端的原生选择器（宿主用 contextBridge 暴露的
      // `__DSH_DIRECTORY_PICKER__`）；web 模式下没有它，退回手输路径。
      async function refreshMove() {
        try { setMoveInfo(await jget('/move')) } catch { setMoveInfo(null) }
      }

      async function pickFolder() {
        try {
          const p = globalThis.__DSH_DIRECTORY_PICKER__
          if (p && typeof p.pick === 'function') {
            const dir = await p.pick()
            if (dir) setMoveTarget(String(dir))
            return String(dir || '')
          }
          // 没有原生选择器（web 模式、宿主没暴露）：原来点了什么都不发生，像是按钮坏了。
          setMoveMsg('这里打不开文件夹选择器。把文件夹的完整路径直接填进左边的框里，例如 D:\\大肥鱼。')
        } catch (e) {
          setMoveMsg(`打开文件夹选择器失败：${e.message}`)
        }
        return ''
      }

      async function askMove() {
        setMoveAsk(true)
        setMoveMsg('')
        await refreshMove()
      }

      async function doMove() {
        const target = String(moveTarget || '').trim()
        if (!target) { setMoveMsg('先选一个文件夹'); return }
        setMoveBusy(true)
        setMoveMsg('正在搬……东西多的话要等一会儿，别关窗口。')
        try {
          const r = await jpost('/move', { target })
          setMoveAsk(false)
          setMoveTarget('')
          setMoveMsg(
            `搬好了：${r.files} 个文件、约 ${Math.max(1, Math.round((r.bytes || 0) / 1024))}KB，现在在 ${r.to}。`
            + (r.oldDirMoved ? '老目录没删，改名收在旁边的 dsh-fish-backups 里。' : '老目录还在原处（改名没成功），确认无误后你可以自己删。')
            + S('重启 DSH 之后她才会在新位置醒过来；重启之前她记不下新的事（写入会被拒），请现在就重启。')
            + (r.stranded ? ` 侧栏旧会话没全清干净：${r.stranded}` : ''),
          )
        } catch (e) {
          setMoveMsg(`迁移失败：${e.message}`)
        } finally {
          setMoveBusy(false)
        }
      }

      const moveHint = moveInfo
        ? `现在住在 ${moveInfo.root}（${moveInfo.files} 个文件${moveInfo.sizing ? '，正在量大小…' : `，约 ${Math.max(1, Math.round((moveInfo.bytes || 0) / 1024))}KB`}）${moveInfo.moved ? '——已经搬过一次了' : ''}。`
        : ''

      const moveCard = h('div', { style: { marginTop: '14px' } },
        h('div', { className: 'row', style: { alignItems: 'center', gap: '10px' } },
          h('button', { disabled: moveBusy, onClick: askMove }, '迁移工作区…'),
          h('span', { className: 'hint', style: { margin: '0' } }, '把大肥鱼的所有文件迁移至任何你想存放的地方')),
        !moveAsk
          ? (moveMsg ? h('p', { className: 'hint' }, moveMsg) : null)
          : h('div', { style: { marginTop: '10px' } },
              h('p', { className: 'dim' }, S('有些人不想让这些文件待在 C 盘，想挪到 D 盘、E 盘。搬的是整个数据文件夹：事件流、日记、她的房间、配置、登录凭据，全都在里面。')),
              h('p', { className: 'hint' }, S('不要只复制 home 文件夹：她的经历（events.jsonl）和其余文件都在数据文件夹最外层，只拿 home 会剩一个空房间。换机器请用这里的迁移，或先「备份成一份文件」再「从备份恢复」。')),
              h('p', { className: 'hint' }, '搬的是复制 + 逐文件核对字节数。老目录不会删，会改名收在同级的 dsh-fish-backups 里。'),
              h('p', { className: 'hint' }, S('搬完必须重启 DSH 才生效——她现在住哪是在启动时定下来的。搬完到重启之间她记不下新的事，所以搬完请马上重启。')),
              moveHint ? h('p', { className: 'hint' }, moveHint) : null,
              h('p', { className: 'dim' }, '选一个文件夹，会在里面建 dsh-fish 子目录（已有非空的 dsh-fish 不行）。已经放着一份档的文件夹（里面有 events.jsonl）也不行：会直接拒绝，两边什么都不动。'),
              h('div', { className: 'row' },
                h('input', {
                  type: 'text',
                  value: moveTarget,
                  placeholder: '例如：D:\\大肥鱼',
                  style: { flex: '1', minWidth: '220px' },
                  onChange: (e) => setMoveTarget(e.target.value),
                }),
                h('button', { disabled: moveBusy, onClick: pickFolder }, '选择文件夹…')),
              h('div', { className: 'row', style: { marginTop: '8px' } },
                h('button', { disabled: moveBusy || !moveTarget.trim(), onClick: doMove }, moveBusy ? '正在搬……' : '搬到这个文件夹'),
                h('button', { disabled: moveBusy, className: 'ghost', onClick: () => { setMoveAsk(false); setMoveMsg('') } }, '算了')),
              moveMsg ? h('p', { className: 'hint' }, moveMsg) : null))

      // ---- 云端备份那张卡 ----
      // 一个目标一条，每条自己带开关：挂掉一个不影响别的，这就是「降级」的最小单位。
      // 「选目录」这件事在桌面版能直接弹系统文件夹选择器（用户 m03310：不要让人手打路径）。
      // 但 web 版没有 window.__DSH_DIRECTORY_PICKER__，所以两条路都要留：
      // 有选择器就一颗按钮点开选；没有就把话说清楚，让他把路径贴进框里。
      const pickDirFor = async (setField) => {
        const p = globalThis.__DSH_DIRECTORY_PICKER__
        if (p && typeof p.pick === 'function') {
          try {
            const dir = await p.pick()
            if (dir) { setField('dir', String(dir)); return true }
            return false
          } catch { /* 用户取消或被拦，往下走手填 */ }
        }
        setCloudMsg('这里打不开文件夹选择器（网页版没有这个能力）。把文件夹的完整路径贴进上面那个框里，例如 D:\\我的网盘\\大肥鱼备份。')
        return false
      }

      const cloudField = (f, draft, setField) => {
        const v = draft?.[f.key]
        if (f.type === 'bool') {
          return Toggle({
            label: f.label,
            on: v !== false,
            onChange: (x) => setField(f.key, x),
            hint: f.hint || '',
          })
        }
        if (f.type === 'num') {
          return Num({
            label: f.label,
            value: v ?? f.dflt ?? 0,
            onChange: (x) => setField(f.key, Number(x)),
            min: f.lo ?? 0, max: f.hi ?? 999999,
            hint: f.hint || '',
          })
        }
        if (f.type === 'area') {
          return h('div', { className: 'fld' },
            h('div', { className: 'fl' },
              h('span', { className: 'flabel' }, f.label),
              f.hint ? h('span', { className: 'fhint' }, f.hint) : null),
            h('textarea', {
              value: String(v ?? ''),
              placeholder: f.placeholder || '',
              rows: 4,
              style: { width: '100%', fontFamily: 'inherit', fontSize: '12.5px' },
              onChange: (e) => setField(f.key, e.target.value),
            }))
        }
        // 目录只有一个地方要：folder 的 dir。给它一颗「选择文件夹…」+ 仍然可手填的框。
        const isDir = draft?.kind === 'folder' && f.key === 'dir'
        return h('div', { className: 'fld' },
          h('div', { className: 'fl' },
            h('span', { className: 'flabel' }, f.label),
            f.hint ? h('span', { className: 'fhint' }, f.hint) : null),
          h('div', { className: 'row', style: { alignItems: 'stretch' } },
            h('input', {
              type: 'text',
              value: String(v ?? ''),
              placeholder: f.placeholder || '',
              style: { flex: '1', minWidth: '200px' },
              onChange: (e) => setField(f.key, e.target.value),
            }),
            isDir
              ? h('button', {
                  type: 'button',
                  className: 'ghost',
                  onClick: () => { void pickDirFor(setField) },
                }, '选择文件夹…')
              : null))
      }

      const cloudKind = (k) => (cloudState?.kinds ?? []).find((x) => x.kind === k)
      const cloudDraftBody = cloudDraft
        ? h('div', { style: { marginTop: '12px', padding: '10px 0', borderTop: '.5px solid var(--dsw-alias-border-l2)' } },
            h('p', { className: 'grouphd' }, `${cloudDraft.id ? '改这个目标' : '加一个目标'}：${cloudKind(cloudDraft.kind)?.label || cloudDraft.kind}`),
            h('p', { className: 'hint' }, cloudKind(cloudDraft.kind)?.steps || ''),
            h('p', { className: 'hint' }, '密码类的框留空＝不改。要改才重新填；填了才会覆盖掉原来那个。'),
            ...(cloudKind(cloudDraft.kind)?.fields ?? []).map((f) => h('div', { key: f.key },
              cloudField(f, cloudDraft, (key, val) => setCloudDraft({ ...cloudDraft, [key]: val })))),
            h('div', { className: 'fld' },
              h('div', { className: 'fl' }, h('span', { className: 'flabel' }, '给它起个名'),
                h('span', { className: 'fhint' }, '留空就用这种方式的默认名，比如「一个文件夹」。')),
              h('input', {
                type: 'text', value: String(cloudDraft.name || ''), placeholder: '留空用默认名',
                onChange: (e) => setCloudDraft({ ...cloudDraft, name: e.target.value }),
              })),
            h('div', { className: 'row', style: { marginTop: '8px' } },
              h('button', { disabled: cloudBusy, onClick: () => saveTarget(cloudDraft, '存好了。') }, '存下来'),
              h('button', { disabled: cloudBusy, className: 'ghost', onClick: () => testCloudTarget(cloudDraft) }, '先测一下能不能连上'),
              h('button', { disabled: cloudBusy, className: 'ghost', onClick: () => { setCloudDraft(null); setCloudMsg('') } }, '算了')))
        : null

      // 云端备份（2026-11-14，用户 m01090）。
      // 2026-11-14 用户 m02555：三件事本来分成两张卡，读的时候要在两张卡之间来回找。
      // 「手动备份 / 自动备份 / 云端备份」其实是同一件事的三层，摆在一张卡里
      // 从近到远依次往下读才顺。所以这里不再是 group()，而是一段可以直接塞进卡里的内容块。
      const subCard = (title, ...items) => h('div', {
        style: { marginTop: '16px', paddingTop: '12px', borderTop: '.5px solid var(--dsw-alias-border-l2)' },
      }, h('p', { className: 'grouphd', style: { margin: '0 0 6px', fontSize: '12px' } }, title), ...items)

      // 云端每一处的动作：标题写成整句话，下面跟一句「它到底会做什么」（2026-11-14 用户 m04053：
      // 「这几个按钮根本搞不明白是干什么用的」）。两三个字的按钮就是让人猜，猜不出来就不敢点。
      const cloudAction = (label, hint, onClick) => h('div', { style: { margin: '8px 0' } },
        h('button', { disabled: cloudBusy, className: 'ghost', onClick }, label),
        h('p', { className: 'hint', style: { margin: '3px 0 0' } }, hint))

      const cloudBlock = h('div', null,
          h('p', { className: 'hint' }, '本地那一份永远先存，云端备份是本地文件损坏时候的兜底，以及提供一种便捷性。'),
          h('p', { className: 'hint' }, '默认关闭，启用需要先按照流程把下方的云端配置填完，测试通畅，才能打开开关。'),
          h('p', { className: 'hint' }, '只会送「带日子的历史档」，跟自动备份同一个节奏（默认一天一份）。「最新的」那份默认不送——半小时一刷新，等于半小时上传一个备份，会把网盘的免费额度烧光。'),
          // 2026-11-14 用户 m04003：这四个旋钮是同一层的四件事——送不送、多久送、连不连「最新」、
          // 每处留几份。原来竖着排四行，读完要上下扫四遍才拼得出「现在到底怎么在送」；
          // 摆成 2×2，左上「开不开」对着右上「多久」、左下「连不连最新」对着右下「留几份」。
          // 加密与渠道是下一层（锁不锁、送到哪儿），所以从第三行开始。
          h('div', {
            style: {
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: '12px 16px',
              alignItems: 'start',
              marginTop: '4px',
            },
          },
            h('div', null,
              Toggle({
                label: '往云端送',
                on: cloudOn,
                // 打不开的时候要说清是缺什么，不能只让开关回弹（用户 m02555 的原始反馈）。
                onChange: toggleCloudOn,
                hint: cloudOn ? '开着' : '关着',
              }),
              // 开关为什么没动，就写在开关正下方（m03127 用户：「关了之后点不开」）。
              cloudGate ? h('p', { className: 'hint', style: { color: 'var(--dsw-alias-label-warning, #b26a00)' } }, cloudGate) : null),
            Num({
              label: '多久送一次',
              value: cloudEvery,
              onChange: (v) => patchCloud({ everyDays: Number(v) }, () => setCloudEvery(v)),
              min: 1, max: 30, unit: '天',
              hint: '1 = 每天',
            }),
            Toggle({
              label: '「最新」那份也送',
              on: cloudLatestUp,
              onChange: (v) => patchCloud({ latestUp: v }, () => setCloudLatestUp(v)),
              hint: '默认关。开着的话每次刷「最新」都会往云端传一次（半小时一次），坚果云这类 1GB/月的额度会被烧光。',
            }),
            Num({
              label: '每个地方留几份',
              value: cloudKeep,
              onChange: (v) => patchCloud({ keep: Number(v) }, () => setCloudKeep(v)),
              min: 1, max: 60, unit: '份',
              hint: '这里（还有那个网盘里）只留最新的这么多份，更早的自动删掉。只删文件名是我们自己起的那种（大肥鱼-自动-…），那个目录里你放的其他文件一律不碰。',
            })),
          Toggle({
            label: '加密之后再送',
            on: cloudEncrypt,
            onChange: (v) => patchCloud({ encrypt: v }, () => setCloudEncrypt(v)),
            hint: S('强烈建议开着。包里有她的身份和你的 B 站凭据，网盘不是保险箱。'),
          }),
          h('div', { style: { marginTop: '8px' } },
            h('p', { className: 'grouphd' }, '加密口令'),
            // 2026-11-14 用户 m03579：这里原来会连着说两遍「没有口令就没法加密」——
            // 一遍是本行的手写文案，一遍是 passProblem 的原话。没设口令时只留 passProblem 那一句；
            // 设过了才用这句讲清「它在哪、丢了会怎样」。
            cloudState?.hasPass
              ? h('p', { className: 'hint' }, `已经设过了${cloudState.passHint ? `（提示：${cloudState.passHint}）` : ''}，指纹 ${cloudState.passFingerprint || ''}。它只存在这台机器上、不进任何一份备份——所以**丢了就真解不开**，自己记牢。`)
              : null,
            cloudState?.passProblem ? h('p', { className: 'hint' }, cloudState.passProblem) : null,
            h('div', { className: 'row' },
              h('input', {
                type: 'password', value: cloudPass, placeholder: '至少 8 个字符',
                style: { flex: '1', minWidth: '200px' },
                onChange: (e) => setCloudPass(e.target.value),
              }),
              h('button', { disabled: cloudBusy || !String(cloudPass).trim(), onClick: setCloudPassword }, '设成这个口令'),
              cloudState?.hasPass
                ? h('button', { disabled: cloudBusy, className: 'ghost', onClick: async () => { setCloudPass(''); await jpost('/cloud/pass', { pass: '' }).then(() => { setCloudMsg('口令清掉了。之后再传的就是明文——想清楚再这么做。'); return refreshCloud() }).catch((e) => setCloudMsg(`没清成：${e.message}`)) } }, '清掉口令')
                : null)),

          h('div', { style: { marginTop: '14px' } },
            h('p', { className: 'grouphd' }, '送到哪儿'),
            !cloudState
              ? h('p', { className: 'hint' }, '状态还没读到。')
              : (cloudState.targets?.length
                  ? h('div', null, ...cloudState.targets.map((t) => h('div', {
                      key: t.id,
                      style: { padding: '8px 0', borderTop: '.5px solid var(--dsw-alias-border-l2)' },
                    },
                      h('div', { className: 'row', style: { alignItems: 'center', gap: '8px' } },
                        h('span', { style: { flex: '1', minWidth: '160px' } }, `${t.name}（${t.label || t.kind}）`),
                        h('span', { className: 'dim' }, t.ready ? (t.enabled ? '在用' : '关着') : (t.problem || '还没填完'))),
                      t.pending
                        ? h('p', { className: 'hint' }, `上次没送成：${t.pending.why || '不知道什么原因'}。试了 ${t.pending.tries || 1} 次，下次 ${t.pending.nextAt ? new Date(t.pending.nextAt).toLocaleString() : '稍后'} 再试。`)
                        : null,
                      h('div', { className: 'row', style: { marginTop: '4px', alignItems: 'center' } },
                        h('button', {
                          disabled: cloudBusy,
                          className: 'ghost',
                          onClick: () => setCloudManage(cloudManage === t.id ? '' : t.id),
                        }, cloudManage === t.id ? '收起' : '管理这一处'),
                        cloudManage === t.id
                          ? null
                          : h('span', { className: 'hint' }, '要改设置、测连接、暂停、删掉、看云上存了什么，都在这颗里面。')),
                      cloudManage === t.id
                        ? h('div', {
                            style: { marginTop: '2px', paddingLeft: '10px', borderLeft: '.5px solid var(--dsw-alias-border-l2)' },
                          },
                          cloudAction(t.enabled ? '先停一停，别再往这儿送了' : '继续往这儿送',
                            t.enabled ? '只停这一处，别的地方照常送；云上已经传上去的那几份不会跟着删。'
                              : '它已经填完了，继续就是恢复往这儿送。',
                            () => saveTarget({ ...t, enabled: !t.enabled })),
                          cloudAction('改这里的设置',
                            '地址、账号、目录这些。密码类的框留空＝不改。',
                            () => { const d = { ...t }; for (const f of (cloudKind(t.kind)?.fields ?? [])) if (f.type === 'pass') d[f.key] = ''; setCloudDraft(d); setCloudMsg('') }),
                          cloudAction('看看现在还连得上吗',
                            '只测连通，不传任何东西，也不动云上已有的那几份。',
                            () => testCloudTarget(t)),
                          t.kind === 'smtp' ? null : cloudAction(
                            cloudRemoteLoading === t.id ? '正在问那边有哪些份……' : '看看云上已经存了哪几份',
                            '列出来之后能取回本机，也能就地恢复。',
                            () => viewCloudRemote(t)),
                          cloudAction(cloudDelConfirm === t.id ? '真的删掉' : '删掉这一处',
                            '只删这台机器上的这条配置；云上已经传上去的备份不会跟着消失，但这条配置要重新填一轮才能加回来。',
                            () => {
                              if (cloudDelConfirm !== t.id) { setCloudDelConfirm(t.id); return }
                              setCloudDelConfirm('')
                              removeTarget(t.id)
                            }))
                        : null)))
                  : h('p', { className: 'hint' }, '还没加任何一个地方。加好一个之后，每一处都会长出一颗「管理这一处」——改设置、测连接、暂停、删掉、看云上存了什么都在里面。')),
            h('div', { className: 'row', style: { marginTop: '10px' } },
              h('select', {
                value: kindChosen,
                onChange: (e) => setCloudNewKind(e.target.value),
                style: { flex: '1', minWidth: '160px' },
              }, ...(cloudState?.kinds ?? []).map((k) => h('option', { key: k.kind, value: k.kind }, k.label))),
              h('button', { disabled: cloudBusy || !kindChosen, onClick: () => { setCloudDraft(targetDraftOf(kindChosen)); setCloudMsg('') } }, '点击配置')),
            cloudDraftBody,
            cloudRemote
              ? h('div', { ref: cloudRemoteRef, style: { marginTop: '12px', padding: '10px 0', borderTop: '.5px solid var(--dsw-alias-border-l2)' } },
                  h('p', { className: 'grouphd' }, `「${cloudRemote.target?.name || cloudRemote.target?.kind}」那边现在有：`),
                  h('p', { className: 'hint' }, '云上放着的是加密过的（文件名后面多个 .enc），不是普通的 json。想拿回去：点「取到本机」会解开并放进备份文件夹，之后用上面「从备份恢复」导入；点「直接恢复」是就地换上这份档，不经过文件。'),
                  cloudRemote.items?.length
                    ? h('p', { className: 'hint' }, `${cloudRemote.items.length} 份，合计 ${(cloudRemote.items.reduce((s, it) => s + (Number(it.bytes) || 0), 0) / 1048576).toFixed(1)}MB。只算这个目录里的文件；git 历史另算，删旧份也不会让它变小。`)
                    : null,
                  cloudRemote.items?.length
                    ? h('div', null, ...cloudRemote.items.map((it) => h('div', { key: it.name, className: 'row', style: { gap: '8px', marginTop: '4px' } },
                        h('span', { className: 'dim', style: { flex: '1', minWidth: '180px' } }, `${it.name}${it.bytes ? `　${Math.max(1, Math.round(it.bytes / 1024))}KB` : ''}`),
                        h('button', {
                          disabled: cloudBusy,
                          className: 'ghost',
                          onClick: () => downloadFromCloud(cloudRemote.target, it.name),
                        }, '取到本机'),
                        h('button', {
                          disabled: cloudBusy,
                          className: 'ghost',
                          onClick: () => restoreFromCloud(cloudRemote.target, it.name),
                        }, '直接恢复'))))
                    : h('p', { className: 'hint' }, '还没有我们传上去的份。'),
                  h('div', { className: 'row', style: { marginTop: '6px' } },
                    h('button', { className: 'ghost', onClick: () => setCloudRemote(null) }, '收起')))
              : null),

          h('div', { style: { marginTop: '14px' } },
            h('p', { className: 'hint' }, cloudState
              ? (cloudState.enabled === false
                  ? '关着。开着之后按上面的节奏自动送。'
                  : (cloudState.due ? `这一份马上送（${cloudState.dueWhy}）。` : `下一份：${cloudState.dueWhy}。`))
                + (cloudState.newest ? `本地最新的一份是 ${cloudState.newest.name}。` : '本地还没有历史备份，先让自动备份攒一份。')
                + (cloudState.lastName ? `上次送上去的是 ${cloudState.lastName}。` : '')
              : '状态还没读到。'),
            h('div', { className: 'row', style: { marginTop: '8px' } },
              h('button', { disabled: cloudBusy || !cloudState?.targets?.some((t) => t.ready && t.enabled), onClick: cloudNow }, cloudBusy ? '正在送……' : '现在就送一份'),
              h('button', { disabled: cloudBusy, className: 'ghost', onClick: () => refreshCloud(true) }, '刷新状态')),
            cloudMsg ? h('p', { className: 'hint' }, cloudMsg) : null))

      // ---- 每日报告的日期条（2026-11-24，用户 m01411 / m01579 / m01711）----
      // 原来 dates 全量铺成按钮，一行五颗：本机 25 份就 5 行，一年 365 份约 73 行，
      // 要滑到下面那几张卡得滑好久。这块要的是「选一个日子」，不是浏览全部日子。
      // 现在三层入口：
      //   ① 最近十天常驻按钮——最常点的就是这几天，一次点击；
      //   ② 「选一个日子」展开一块月历——一屏一个月，没报告的日子灰着。
      //      选项一多就不适合再铺成一条长列表（NN/g 的日期输入建议：可选项过十个
      //      就该换成日历/输入），日历负责「看得见哪天有」，也顺手把空月看明白；
      //   ③ 一个日期框——知道是哪天就直接写 2026-09-03，不用在月历上翻。
      // 选一个日子就把那天的报告直接打开——只换个按钮颜色、正文仍收着，
      // 人会以为「点了没反应」（2026-11-24，用户 m01579）。
      // 日期属于数据，一份都不删；收的只是入口。
      const REPORT_RECENT = 10
      const pickReport = async (d) => {
        if (!d) return
        // 请求序号（2026-11-24，用户 m02329）：日期框在取数期间也能写，两次请求可能回来颠倒了。
        // 后发先到的那个才算数，前一次的回包直接丢掉。
        const seq = (reportSeq.current += 1)
        setBusy('rep')
        setReportHint('')
        try {
          const r = await jget(`/reports?date=${d}`)
          if (seq !== reportSeq.current) return
          setReports(r)
          setShowReport(true)
        } catch (e) {
          if (seq === reportSeq.current) setErr(e.message)
        } finally {
          if (seq === reportSeq.current) setBusy('')
        }
      }
      // 月历：一屏一个月。有报告的日子是按钮，没有的只灰着——
      // 灰格子不是错，是「那天没醒，自然没有这份报告」。
      // 2026-11-24（用户 m02329）：这一块原来是一整份内联月历，和 00-shell.js 的 calPicker
      // 是两份复制品（改一处漏一处）。现在只留这层薄壳，日期数学、灰格子、翻月全走共享那份。
      const reportCalendar = (dates, picked, busyOne) => {
        // 别拿「这个月有没有报告」当门槛：翻到空月份正是要看的——她那个月没醒，
        // 一屏全灰比「翻不过去」更说明问题（2026-11-24，用户 m02329）。
        const month = /^\d{4}-\d{2}$/.test(reportMonth) ? reportMonth : (calMonthOf(picked) || calMonthOf(dates[0]))
        return calPicker({
          days: dates,
          month,
          picked,
          busy: busyOne,
          setMonth: setReportMonth,
          onPick: (d) => { void pickReport(d); setReportOpen(false) },
          onMiss: (d) => setReportHint(`${d} 那天没有报告（那天没醒）。`),
          emptyTitle: S('这一天没有报告——没醒就没有这一份。'),
          haveTitle: S('这一天醒过，有一份报告。'),
          inputTitle: S('知道是哪天就写上，比如 2026-09-03；写完就打开那天的报告。'),
          prevTitle: S('往前一个月。'),
          nextTitle: S('往后一个月。'),
          recentTitle: S('回到最近有报告的那个月。'),
        })
      }
      const reportDateBar = () => {
        const dates = reports.dates
        const busyOne = busy === 'rep'
        const picked = reports.date || ''
        return h('div', null,
          h('div', { className: 'row', style: { alignItems: 'center', flexWrap: 'wrap', marginBottom: '6px' } },
            ...dates.slice(0, REPORT_RECENT).map((d) => h('button', {
              key: d,
              disabled: busyOne,
              title: S('这一天她醒过，有一份报告。'),
              onClick: () => { void pickReport(d) },
              style: d === reports.date ? { borderColor: 'var(--dsw-alias-state-business-primary)' } : undefined,
            }, d)),
            h('span', { className: 'dim' }, `共 ${dates.length} 份`)),
          // 更早的那一截另起一行，收在一个「选一个日子」里：
          // 混在同一行会把最近十天挤得换行，而且月历和按钮抢位置。
          // 报告一多（一年 365 份）就不该再铺成一长条——摊开是一屏一个月，
          // 只有有报告的日子能点，没有的灰着，一屏就把那个月看明白了。
          // 一份报告都没有的时候不摆这个入口：点开是一屏全灰的月历，什么也挑不出来
          // （2026-11-24，用户 m02329 的第 4 条）。
          dates.length ? h('div', { className: 'row', style: { alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' } },
            h('button', {
              disabled: busyOne,
              title: S('更早的日子从这里挑：摊开是一个月一格，有报告的日子能点。'),
              onClick: () => {
                // 展开时先落在「正在看的那个月」，没选过就落在最近有报告的那个月。
                if (!reportOpen) setReportMonth(calMonthOf(picked) || calMonthOf(dates[0]))
                setReportOpen(!reportOpen)
              },
            }, reportOpen ? '收起日子' : '选一个日子'),
            h('span', { className: 'dim' }, reportOpen
              ? '有报告的日子能点，没有的灰着；也可以直接写是哪天。'
              : '近十天在上一行；更早的从这里挑。')) : null,
          reportOpen && dates.length ? reportCalendar(dates, picked, busyOne) : null,
          // 取数期间不再只有按钮变灰：说一句在等什么（第 5 条）。
          reportHint ? h('p', { className: 'hint' }, reportHint) : null,
          h('div', { className: 'row', style: { alignItems: 'center', flexWrap: 'wrap' } },
            busyOne
              ? h('span', { className: 'dim' }, '正在读那天的报告…')
              : showReport && reports.date
                ? h('span', { className: 'dim' }, `正在看 ${reports.date}`)
                : h('span', { className: 'dim' }, '点一个日期，那天的报告就在下面打开。'),
            h('button', { disabled: busyOne || !reports.date, onClick: () => setShowReport(!showReport) }, showReport ? '收起报告' : '展开报告'),
            h('button', { disabled: busyOne || !reports.date, onClick: downloadReport }, '导出报告'),
            h('button', {
              title: '点了只是把这个文件夹的路径复制到剪贴板（不会弹窗口）——粘到资源管理器地址栏回车就能打开。',
              onClick: () => copyPath(dataPaths?.out || ''),
            }, '查看文件夹')),
          showReport && reports.md ? h('pre', { style: { marginTop: '8px', maxHeight: '320px', overflow: 'auto' } }, reports.md) : null)
      }

      // 判决账里的时间：给人看的短格式（月-日 时:分），坏时间就给空。
      const decisionWhen = (iso) => {
        const t = new Date(iso)
        if (Number.isNaN(t.getTime())) return ''
        const p = (n) => String(n).padStart(2, '0')
        return `${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}`
      }
      // issue #270：最近一次来自别的家的调用被拒（时间 / 工具 / cwd → root / code）。
      const lastDenied = s?.lastDenied && typeof s.lastDenied === 'object' ? s.lastDenied : null

      const dataPage = h('div', { className: 'page' },
        group('数据在哪',
          '一个文件夹装全部。想备份、想搬走、想看原始记录，都在这一格里。',
          h('div', null,
            h('p', { className: 'dim' }, '文件夹里的「说明.md」写了每个文件是什么。'),
            h('div', { className: 'row' },
              h('button', {
                disabled: !dataPaths?.root,
                onClick: () => copyPath(dataPaths?.root || ''),
              }, dataPaths?.root ? '复制数据文件夹路径' : '路径还没读到')),
            moveCard)),
          h('div', null,
            h('p', { className: 'dim', style: { marginBottom: '4px' } }, '最近一次被拒'),
            lastDenied
              ? h('p', { className: 'hint' },
                  `${decisionWhen(lastDenied.at) || lastDenied.at || ''} · ${lastDenied.tool || '?'} · ${lastDenied.cwd || '?'} → ${lastDenied.root || '?'} · ${lastDenied.code || '?'}`)
              : h('p', { className: 'hint' }, '还没有被拒的调用。')),

        // ---- 备份（2026-11-14，用户 m02555）----
        // 三件事在一张卡里，从近到远排：手上这一份 → 机器自己攒的那批 → 送到机器之外。
        // 原来「自动备份」和「云端备份」各占一张卡，读的人要在两张卡之间来回对照
        // 「哪个开关管哪个」；它们本来就是同一条链上的三层。
        // 用 groupFull 而不是 group：这张卡现在有三层，塞在一窄列里，
        // 「JSON 那一行」和「往云端填地址」都会挤成一条竖缝。整行宽才好读。
        groupFull('备份与恢复',
          S('备份是一份 json：事件流、配置、日记、她的房间、头像都在里面。换台机器，或者想重开一局之前，先存一份。'),
          S('换机器或换盘时，请把整个数据文件夹一起搬，或用这里的「备份成一份文件」再「从备份恢复」；只复制 home 文件夹会丢掉 events.jsonl，她会被当成只剩一个空房间。'),
          // 2026-11-16，用户 m00979：这三个开关其实都同时管自动备份与云端备份——云端推的就是
          // 自动备份写出的那份文件。不先说明，读的人会以为云端另有一套、改这里不生效。
          h('p', { className: 'hint' }, '这一段三个开关同时管两个地方：自动备份，和云端备份——云端推的就是自动备份写出的那份文件，所以这里改了，云端那份也跟着变。手动「备份成一份文件」不看它们，永远是全量。'),
          // 2026-11-16，用户 m00712 / m00818：一个开关管两条无人值守的渠道（自动 + 云端），
          // 放在卡片最上面——用云端的人未必会展开「自动备份」那一段；云端推的就是自动备份
          // 写出的那份文件，本来就该同进同出，拆成两个开关只会长期不一致。
          // 手动「备份成一份文件」不归它管（那是当场按下、旁边写着后果的一次性动作）。
          Toggle({
            label: '自动备份与云端备份带上登录凭据',
            on: backupSecrets,
            onChange: (v) => {
              setBackupSecrets(v)
              void patchBackup({ withSecrets: v })
            },
            hint: '默认关：B 站登录 cookie、云端目标里的令牌 / 应用密码 / 授权码都会被擦成空值，恢复后重新贴一次就能接着用。自动备份会被网盘同步、云端再推一份，这两条路是最不该装账号的。「仅核心数据」模式下打开它，会把「主人资料」一并带上——B 站登录只存在那份文件里。',
          }),
          // 加密过的包（`.json.enc`）也能从这颗按钮进来（2026-11-14 用户 m03675）：
          // 他不接受「先去云端那一栏取一份」这条路——大多数人是网盘客户端先下到本地，
          // 文件落在哪儿、叫什么名字都有可能，导入按钮得自己认。
          h('p', { className: 'hint' }, '从网盘下载下来的 `.enc` 加密包也能直接选：这颗按钮不挑扩展名，认的是文件内容。'),
          h('div', null,
            h('p', { className: 'hint' }, '备份含会话压力的轮末采样和压缩配对读数。一般运行日志和旧备份会排除。'),
            // 手动这一颗始终是全量（2026-11-16，用户 m00712）：自动/云端的凭据开关不管它。
            // 备份能发出去、能放网盘，所以这件事要写在按钮旁边，不能只在迁移卡里提一句。
            h('p', { className: 'hint' }, '也含主人身份和 B 站登录凭据（登录过的话）。拿到这份文件就能用你的 B 站登录，别随手发给别人。自动备份与云端那份默认不带凭据，不受这里影响。'),
            backupMsg ? h('p', { className: 'hint' }, backupMsg) : null,
            restoreBad
              ? h('div', { style: { marginTop: '10px' } },
                  h('p', { className: 'dim' }, `这份备份里有 ${restoreBad.count} 个文本文件读出来是碎字（早先导出时丢过字节，不是这次弄坏的）：`),
                  h('p', { className: 'hint' }, someOf(restoreBad.files, restoreBad.count)),
                  h('p', { className: 'hint' }, '现在的档什么都没动。可以跳过这些文件、其余照常恢复；也可以先不动。'),
                  h('div', { className: 'row' },
                    h('button', {
                      disabled: backupBusy,
                      onClick: () => {
                        if (restoreBad.cloud) return restoreFromCloud(restoreBad.cloud.target, restoreBad.cloud.name, true)
                        if (restoreBad.obj && restoreBad.obj.__enc) return pushRestoreEnc(restoreBad.obj.buffer, true)
                        return pushRestore(restoreBad.obj, true)
                      },
                    }, '跳过这些文件继续恢复'),
                    h('button', {
                      disabled: backupBusy,
                      className: 'ghost',
                      onClick: () => { setRestoreBad(null); setBackupMsg(''); setCloudMsg('') },
                    }, '先不动')))
              : null),

          // 第一层：手动备份（浏览器下载，全量、什么都不缺）。
          subCard('手动备份',
            h('div', { className: 'row' },
              h('button', { disabled: backupBusy, onClick: backupNow }, '备份成一份文件'),
              h('button', { disabled: backupBusy, onClick: restoreFromFile }, '从备份恢复')),
            h('p', { className: 'hint' }, '这份手动全量备份包含「对话原文」档案，里面是明文原话；自动备份和云备份都不含 archive，不会把原文带上云。'),
            h('p', { className: 'hint' }, '恢复不会覆盖删除：现在的档会整体改名到 dsh-fish-backups/pre-restore-<时间>，写坏了还能换回来。')),

          // 第二层：自动备份（2026-11-14，用户 m00002）。默认开着、每天一份、留 2 份。
          subCard('自动备份',
            h('p', { className: 'hint' }, '定时扫描数据有没有改动，有改动就存一份到数据文件夹的 backups 里。存几份可以在下面调。数据文件夹搬到哪，它就跟着存到哪。'),
            h('p', { className: 'hint' }, '自动备份不带 B 站封面缓存（out/covers）。上面手动备份仍然是全量，什么都不缺。'),
            h('p', { className: 'hint' }, '还有一份「最新的」：启动和退出 DSH 时各扫一次存储，中间也隔一阵看一眼，确保留在那的是最新的一份。'),
            Toggle({
              label: '定时备份',
              on: backupOn,
              onChange: (v) => patchBackup({ enabled: v }, () => setBackupOn(v)),
              // 按代码里真实的节奏写，别让人以为「定时」就是每分每秒都在存：
              // 兜底那一份是每 30 分钟看一眼（有新东西才刷），历史档按「多久存一份」走，
              // 启动首拍与退出前各强刷一次。
              hint: backupOn
                ? '开着：每半小时左右看一次数据有没有变，变了就刷「最新的」；带日子的那几份按下面设的天数存；每次打开、关掉 DSH 也各扫一次。'
                : '关着——不会自己存，点了也不会',
            }),
            // 两个数字框并排（2026-11-14 用户 m03310：「多久存一份，和留几份这两个按钮并排」）。
            // 它们是一件事的两面（多久一份 × 留几份），竖着排会白占两行高度。
            h('div', { className: 'row', style: { alignItems: 'flex-start' } },
              Num({
                label: '多久存一份',
                value: backupEvery,
                onChange: (v) => patchBackup({ everyDays: Number(v) }, () => setBackupEvery(v)),
                min: 1, max: 30, unit: '天',
                hint: '1 = 每天一份',
              }),
              Num({
                label: '留几份',
                value: backupKeep,
                onChange: (v) => patchBackup({ keep: Number(v) }, () => setBackupKeep(v)),
                min: 1, max: 60, unit: '份',
                hint: '多出来的自动删掉，只删它自己攒的那些；「最新的」那份不算在里头',
              })),
            Toggle({
              label: '自动备份与云端只保留核心数据',
              on: backupScope.coreOnly,
              onChange: (coreOnly) => {
                const next = { ...backupScopeRef.current, coreOnly }
                backupScopeRef.current = next
                setBackupScope(next)
                void patchBackup({ coreOnly })
              },
              hint: '保留事件流、设置、日记、身份和房间资料。云端那份跟着一起变，从新备份生效。恢复只会放回包内的文件。',
            }),
            Toggle({
              label: '自动备份与云端不含媒体与桥接附件',
              on: backupSkipAttachments,
              onChange: (v) => {
                setBackupSkipAttachments(v)
                void patchBackup({ skipAttachments: v })
              },
              hint: '跳过图片、电子书、音视频、压缩包和超过 4MB 的文件，以及 media、updates、home/.dsh-im 这些附件目录；云端那份也跟着变小。手动「备份成一份文件」不受影响。邮件目标塞不下时，靠它把包压小。',
            }),
            h('p', { className: 'hint' }, '「仅核心」模式下额外带上哪些：'),
            backupScope.coreOnly && [
              ['attachments', '微信附件'],
              ['media', '媒体'],
              ['outings', '外出产物'],
              ['updates', '更新包'],
              ['owner', '主人资料（含 B 站登录凭据）'],
            ].map(([key, label]) => {
              // 「带上登录凭据」一开，主人资料就跟着进包：B 站 cookie 只在那份文件里，
              // 而 config.json（云端目标令牌）本来就是核心文件，不带 owner.json 会变成
              // 「令牌进了包、cookie 没进」。这里显示成已带、点不动，别让人看着没勾却装了账号
              // （2026-11-16，用户 m00871）。
              const forced = key === 'owner' && backupSecrets
              return h('label', { key },
                h('input', {
                  type: 'checkbox',
                  checked: forced || backupScope.extras.includes(key),
                  disabled: forced,
                  onChange: (e) => {
                    if (forced) return
                    const cur = backupScopeRef.current
                    const extras = e.target.checked
                      ? [...cur.extras, key]
                      : cur.extras.filter((item) => item !== key)
                    const next = { ...cur, extras }
                    backupScopeRef.current = next
                    setBackupScope(next)
                    void patchBackup({ extras })
                  },
                }),
                forced ? '主人资料（含 B 站登录凭据，随上面那个开关一起带上）' : label,
              )
            }),
            h('p', { className: 'hint' }, autoState
              ? (autoState.count
                  ? `现在攒着 ${autoState.count} 份，一共 ${autoState.sizeText || ''}。${autoState.latest ? '最新的那份在。' : ''}${autoState.enabled === false ? '（已经关掉了，这些会一直留着）' : (autoState.due ? '这一份马上就存。' : `下一份：${autoState.dueWhy}。`)}`
                  : (autoState.latest
                      ? `只有最新那一份，${autoState.sizeText || ''}。${autoState.enabled === false ? '（已经关掉了）' : '攒够一天的还会另外留一份带日子的，能往回退得更远。'}`
                      : (autoState.enabled === false ? '还没存过。开着之后到点会自动存一份。' : '还没存过。打开 DSH 的这一拍就会存一份，之后到点再存。')))
              : '状态还没读到。'),
            // 1.0.3：这颗不再绑 GitHub Release 目标。POST /backup/auto 本身不依赖云端
            // （服务端两条腿都刷），没有云端目标也该能立刻留一份——README 里就是这么写的。
            h('button', { disabled: backupBusy, onClick: generateHistoryBackup }, '现在生成一份历史备份'),
            autoBackupResult && h('p', { role: 'status', className: 'hint' }, autoBackupResult),
            autoState?.items?.length
              ? h('div', null,
                  h('p', { className: 'hint' }, '现在留着这几份（新的在上面）：'),
                  ...autoState.items.slice(0, 5).map((it) => h('div', { key: it.name, style: { marginTop: '4px' } },
                    h('span', { className: 'dim' }, `${it.name}　${Math.max(1, Math.round((it.bytes || 0) / 1024))}KB`))))
              : null,
            // 存在哪儿：用户原话（m02795）「加一个提示说明这个备份存到了哪里，
            // 或者做成一个按钮，点击之后复制备份文件夹的路径，自己去文件管理器复制跳转」。
            // 两样都给：路径直接写在明面上，旁边一颗复制按钮（和「数据在哪」那张卡同一个 copyPath）。
            h('div', { className: 'row', style: { marginTop: '10px' } },
              h('button', {
                disabled: !autoState?.dir,
                className: 'ghost',
                onClick: () => copyPath(autoState?.dir || ''),
              }, autoState?.dir ? '复制备份文件夹路径' : '备份路径还没读到')),
            h('p', { className: 'hint' }, autoState?.dir
              ? `存在 ${autoState.dir}　——　粘到资源管理器地址栏回车就能打开。想拿一份出去，用上面「手动备份」。`
              : '存在哪个目录还没读到，刷新一下再看。')),

          // 第三层：送到机器之外（2026-11-14，用户 m01090）。
          // 2026-11-14 用户 m03310：这一段默认折叠，只留标题和一颗「点击配置」，
          // 点开才摊出那七八个字段、目标列表和口令区。多数人不用云端，
          // 一进来就该先看见「手动」「自动」这两层。
          h('div', { style: { marginTop: '16px', paddingTop: '12px', borderTop: '.5px solid var(--dsw-alias-border-l2)' } },
            h('div', { className: 'row', style: { alignItems: 'center', justifyContent: 'space-between' } },
              h('p', { className: 'grouphd', style: { margin: 0, fontSize: '12px' } }, '云端备份'),
              h('button', {
                type: 'button',
                className: 'ghost',
                onClick: () => setCloudOpen((x) => !x),
              }, cloudOpen ? '收起' : '展开')),
            cloudOpen ? cloudBlock : h('p', { className: 'hint', style: { marginTop: '6px' } },
              cloudState?.enabled
                ? `${(cloudState.targets ?? []).filter((t) => t.ready && t.enabled).length} 个地方在用。点「展开」看详细设置。`
                : '默认关着。点「展开」加一个地方（一个网盘同步目录最快，零注册），配好再打开。'))),

        groupFull('每日报告',
          S('她醒过的日子各有一份；点一个日期就打开那天的报告，更早的从下面那行挑。'),
          !reports.dates.length
            ? h('p', { className: 'empty' }, S('还没有报告，她醒过一次之后才有。'))
            : reportDateBar()),

        // ---- 运行日志导出 ----
        // 为什么单独一张卡：她某晚没说话、没刷站、没写日记，只看状态页是猜不出来的。
        // 三件事分开做——预览（小）、导出（大、纯文本、给 AI 看）、清空（单独一次点击）。
        group('运行日志导出',
          S('出问题时导出来发给开发者或 AI；不含 cookie 和她的原话。'),
          !logTail ? h('p', { className: 'empty' }, logBusy ? '读取中…' : '还没读。')
            : h('div', null,
                h('p', { className: 'hint' },
                  !logTail.exists
                    ? '还没有日志文件。插件启动一次之后才会有。'
                    : `${logTail.lines?.length || 0} 行 · 上限 ${Math.round((logTail.maxBytes || 0) / 1024 / 1024)}MB · 保留 ${logTail.keep || 0} 份`),
                logTail.lines?.length
                  ? h('div', { style: {
                      maxHeight: '104px', overflowY: 'auto', overflowX: 'hidden',
                      border: '0.5px solid var(--dsw-alias-border-l2)', borderRadius: '8px',
                      padding: '6px 8px',
                    } },
                    h('pre', null, logTail.lines.slice(-200).join(String.fromCharCode(10))))
                  : null),
          h('div', { className: 'row' },
            h('button', {
              onClick: () => {
                setLogBusy(true)
                jget('/log?lines=200').then(setLogTail).catch(() => {}).finally(() => setLogBusy(false))
              },
            }, logBusy ? '读取中…' : '刷新预览'),
            h('button', {
              onClick: () => { window.location.href = API + '/log/export?lines=300' },
            }, '导出日志'),
            h('button', {
              onClick: () => {
                if (!window.confirm('清空当前日志？轮转出的旧日志和导出过的文件不受影响。')) return
                jpost('/log/clear', {}).then(() => jget('/log?lines=40')).then(setLogTail).catch(() => {})
              },
            }, '清空日志')),
          h('p', { className: 'hint' }, S('导出的是纯文本：版本、自检结果、脱敏后的配置、日志末尾。没有 cookie，没有她说过的话。'))),

        // ---- 判决账（2026-11-29，用户 m00311）----
        // 单独一张卡：它回答的是「她为什么醒 / 为什么没醒」，不是「插件运行时报了什么错」。
        // 只读，不参与任何判定，也不进她的提示词。放在数据列，不和运行日志混。
        group('判决账',
          S('她每一次醒来、没醒，为什么，回没回。只记账，不参与她的判断，也不进她的提示词。'),
          !decisions
            ? h('p', { className: 'empty' }, decisionsBusy ? '读取中…' : '还没读。')
            : h('div', null,
                h('p', { className: 'hint' },
                  `近 ${decisions.days} 天一共 ${decisions.total} 条。`),
                decisions.groups?.length
                  ? h('div', { style: { marginTop: '8px' } },
                      h('div', {
                        className: 'row',
                        style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', padding: '3px 0' },
                      },
                        h('span', { style: { flex: '1' } }, '原因'),
                        h('span', { style: { width: '48px', textAlign: 'right' } }, '次数'),
                        h('span', { style: { width: '40px', textAlign: 'right' } }, '醒'),
                        h('span', { style: { width: '48px', textAlign: 'right' } }, '开口')),
                      ...decisions.groups.map((g) => h('div', {
                        key: g.code,
                        className: 'row',
                        style: { padding: '3px 0', borderTop: '0.5px solid var(--dsw-alias-border-l2)' },
                      },
                        h('span', { style: { flex: '1' } }, g.label || g.code),
                        h('span', { style: { width: '48px', textAlign: 'right' } }, String(g.count)),
                        h('span', { style: { width: '40px', textAlign: 'right' } }, String(g.woke || 0)),
                        h('span', { style: { width: '48px', textAlign: 'right' } }, String(g.replied || 0)))))
                  : h('p', { className: 'empty' }, S('近七天还没有账。')),
                decisions.recent?.length
                  ? h('details', { style: { marginTop: '10px' } },
                      h('summary', { style: { cursor: 'pointer', fontSize: '12px' } },
                        `最近 ${Math.min(20, decisions.recent.length)} 条`),
                      h('div', { style: { maxHeight: '180px', overflow: 'auto', marginTop: '6px' } },
                        ...decisions.recent.slice(0, 20).map((d, i) => h('p', {
                          key: `${d.at || ''}-${i}`,
                          className: 'hint',
                          style: { margin: '2px 0' },
                        }, `${decisionWhen(d.at)}　${d.woke ? (d.replied ? '开口' : '醒了没说') : '没醒'}　${d.why || ''}`))))
                  : null),
          h('div', { className: 'row' },
            h('button', {
              onClick: () => {
                setDecisionsBusy(true)
                jget('/decisions?days=7').then(setDecisions).catch(() => {}).finally(() => setDecisionsBusy(false))
              },
            }, decisionsBusy ? '读取中…' : '刷新判决账'))),

        importCard,

        // 宿主旧了（0.8.1）：比升级自检更基础——先告诉它为什么有个功能没反应。
        compatCard,
        hostCard,

        // 升级自检放在最上面：这类问题不报错，只表现为「升了没变」，得先看见它。
        upgradeCard,

        // 换家留痕（0.6.8）：只在「跟上次不一样」时出现。用户改了 cordis.patch.yml 的 root
        // 之后，侧栏会多一间屋、旧的还在——这里直接把两个路径并排摆出来，省得靠猜。
        state?.homes?.changed === true
          ? h('p', { className: 'hint' },
              `这次住的是 ${state.homes.to}；上一次在 ${state.homes.from}。换家不等于搬家——旧家的东西还在原地，没有并过来。`)
          : null,

        archivedCard,

        blockedCard,

        resetCard)

      const showTab = (id) => tab === id

      if (err && !state) {
        return h('div', { className: 'dfish' },
          h('h2', null, 'XM'),
          h('p', { className: 'sub' }, '读不到状态。'),
          h('pre', { className: 'err' }, err))
      }

      return h('div', { className: 'dfish', ref: (el) => { topEl = el } },
        h('h2', null, 'XM'),
        // 观测站入口（2026-12-04）：本地 beta，默认关。只有 /state 说它开着才摆这条——
        // 关着时后端连 /dsh-fish-webui 都没注册，摆出来就是一个点开 404 的按钮。
        state?.webui?.enabled === true
          ? h('a', { href: API.replace(/\/dsh-fish$/, '/dsh-fish-webui/'), onClick: (event) => {
          event.preventDefault()
          const link = event.currentTarget
          const existing = document.querySelector('dialog[data-fish-webui]')
          if (existing) { existing.focus(); return }
          const dialog = document.createElement('dialog')
          dialog.setAttribute('data-fish-webui', '')
          dialog.setAttribute('aria-label', '大肥鱼观测站')
          dialog.style.cssText = 'width:96vw;height:94vh;max-width:none;max-height:none;padding:0;border:1px solid #b8c3d0;border-radius:8px;overflow:hidden'
          const close = document.createElement('button')
          close.type = 'button'
          close.textContent = '×'
          close.title = '关闭观测站'
          close.setAttribute('aria-label', '关闭观测站')
          close.style.cssText = 'position:absolute;right:12px;top:12px;width:32px;height:32px;z-index:1;border:1px solid #b8c3d0;background:white;color:#243041;border-radius:6px;font-size:22px;cursor:pointer'
          close.onclick = () => dialog.close()
          const frame = document.createElement('iframe')
          frame.src = API.replace(/\/dsh-fish$/, '/dsh-fish-webui/')
          frame.title = '大肥鱼观测站'
          frame.style.cssText = 'width:100%;height:calc(100% - 44px);margin-top:44px;border:0'
          dialog.append(close, frame)
          dialog.addEventListener('close', () => { dialog.remove(); link?.focus?.() }, { once: true })
          document.body.appendChild(dialog)
          dialog.showModal()
        },
          className: 'webui-entry' },
          h('span', { className: 'webui-entry-icon', 'aria-hidden': true },
            h('svg', { viewBox: '0 0 24 24' }, h('use', { href: API.replace(/\/dsh-fish$/, '/dsh-fish-webui/icons.svg#i-map') }))),
          h('span', { className: 'webui-entry-copy' },
            h('span', { className: 'webui-entry-title' }, '打开观测站'),
            h('span', { className: 'webui-entry-detail' }, '总览 · 记忆星图 · 日记 · 事件流')),
          h('span', { className: 'webui-entry-arrow', 'aria-hidden': true }, '→'))
          : null,
        h('p', {
          className: 'sub',
          // issue #32：这个数字（counts.total = countEvents().real）从来不只是「她写的」——
          // 她读到的别人说法、开局那份起点、答你的话都在里面。日记不在：日记写在文件里，
          // 事件流只留一条 meta。以前文案写「她记下 N 条」，跟面板上「记下的事」一起被当成了
          // 「她写了 N 条」，于是永远对不上；#59 后续把页头改叫「记录」，跟记忆页同一个叫法。
          // 口径不改（改 real 的定义会动事件流语义与一堆派生数字），把话说清楚。
          title: S('事件流里除系统记账以外的条数：她自己写下的（判断、留话、改口、拒绝、梦这些）、对话里回你的话、她读到的别人说法、记下的你的原话、开局那份起点，还有冷落、申请、请求这类替她记下的事。日记写在文件里，每篇只在系统记录里留一行标记，不算在这里。'),
        },
          // 2026-11-25（用户 m00361）：页头也不写「x / y 天」——分母是成长周期，不是上限；
          // 走过周期后「31 / 30」会被读成进度溢出。周期在「现在」页那行小字里，这里只给总天数。
          s ? `已成长 ${s.day} 天 · ${s.stageName} · 记录 ${s.counts.total} 条${s.counts.meta ? `，另有 ${s.counts.meta} 条系统记录` : ''}` : '读取中…'),
        err ? h('pre', { className: 'err' }, err) : null,
        note ? h('pre', { className: 'ok' }, note) : null,
        // 保存回执只是确认「存到了」，不占页签里的说明位（2026-10-29 用户）。
        autoNote ? h('p', { className: 'ok', style: { margin: '0 0 8px' } }, autoNote) : null,
        // 保存时被跳过的工具名（2026-10-31 issue #14）：和失败框分开——
        // 设置**存下去了**，只是名单里少了几个名字。悄悄少一个是更大的问题，所以必须说出来。
        droppedTools.length
          ? h('div', { className: 'card', style: { margin: '0 0 10px', borderLeft: '3px solid currentColor' } },
              h('div', null, `白名单里有 ${droppedTools.length} 个名字在这台机器上不存在，已经跳过：${droppedTools.join('、')}`),
              h('div', { className: 'dim', style: { marginTop: '4px' } }, '其它设置都存进去了。这些名字可能是以前装的插件留下的，也可能是拼错了。'),
              h('div', { className: 'row', style: { marginTop: '6px' } },
                h('button', {
                  onClick: () => {
                    // 名单里已经没有被丢掉的名字了（服务端存的就是干净那份），
                    // 这里只是把输入框草稿里可能还留着的字一起抹掉，然后收起这条提示。
                    const gone = new Set(droppedTools.map((n) => String(n)))
                    const keep = parseToolNames(toolsAllowText).filter((n) => !gone.has(n))
                    setToolsAllowText(keep.join(', '))
                    setDroppedTools([])
                  },
                }, '也从输入框删掉'),
                h('button', { style: { marginLeft: '8px' }, onClick: () => setDroppedTools([]) }, '知道了')))
          : null,
        // 保存失败是一个要处理的状态，不是提示：一句人话先说清「不是你填错了」，
        // 技术信息另起一行留给开发者，自己点掉。放在页签栏上方，不混进设置项里。
        saveFail
          ? h('div', { className: 'err', style: { margin: '0 0 10px' } },
              // 数字框只在失焦时才收回范围内；打字打到一半越界，也会落到这个框里。那时确实是数填错了。
              // 看的是这一次失败的原因（saveFailRange），不是渲染这一刻输入框里的数。
              h('div', null, saveFail === CFG_MISSING
                ? '设置没从盘上读全：页面上的数字是初值，不是你的设置。这时候改哪一项都不会写盘（盘上的东西没丢）。刷新这一页，或者重启 DSH 再看。'
                : saveFailRange
                  ? '这个数超出了允许的范围，所以没存。改回下面括号里的范围就会自动再存；已经保存的内容没丢。'
                  : '这一项没存上。不是你填错了——已经保存的内容没丢，调整之后再改一次就会重试；实在不行重启 DSH 看看。'),
              h('div', { className: 'dim', style: { marginTop: '4px' } }, `技术信息：${saveFail}`),
              h('div', { className: 'row', style: { marginTop: '6px' } },
                h('button', { onClick: () => setSaveFail('') }, '知道了')))
          : null,
        // 说了话、但系统通知弹不出来时，退到这里。点一下才收起来。
        bubble ? h('div', { className: 'card', style: { borderLeft: '3px solid currentColor' } },
          h('div', { className: 'dim' }, '大肥鱼跟你说话'),
          h('div', { style: { marginTop: '4px' } }, bubble),
          h('div', { className: 'row', style: { marginTop: '6px' } },
            h('button', { onClick: () => setBubble('') }, '知道了'))) : null,

        tabBar,
        // 数字被收进上下限的那句话（2026-11-15）。放在页签栏下面：不管在哪一页都看得见。
        numNote ? h('p', { className: 'hint', role: 'status', style: { margin: '0 0 8px' } }, numNote) : null,
        AUTO_SAVE_TABS.has(tab) ? h('p', { className: 'hint', style: { margin: '0 0 8px' } },
          tab === 'bili' ? '改完自动保存；uid 和昵称、B 站登录各有自己的保存键。' : '改完自动保存。') : null,
        // 2026-11-12（用户要求）：登录态放在页签顶部、紧跟这句提示，进「上网」第一眼就能看见；
        // 放进「B 站登录」组里要往下滚才看得到。只有明确过期才亮，不抢别的内容。
        tab === 'bili' && biliState && biliState.ok === false && biliState.state !== 'none'
          ? h('div', { className: 'biliwarn', style: { margin: '0 0 10px' } },
            h('strong', null, biliState.state === 'expired' ? 'B 站登录已过期' : '没连上 B 站'),
            h('span', null, biliState.state === 'expired'
              ? S('她发不了评论、也收不到 @，也查不了字幕（AI 字幕要登录）。请重新扫码，或粘贴一份新的 cookie。')
              : (biliState.note || '检查一下网络，或重新登录。')),
            h('button', {
              onClick: () => { jget('/bili/state').then(setBiliState).catch(() => {}) },
            }, '重新检测'))
          : null,

        noticeBanner,
        showTab('now') ? nowPage : null,
        showTab('grow') ? growPage : null,
        showTab('home') ? homePage : null,
        showTab('bili') ? biliPage : null,
        showTab('memory') ? memoryPage : null,
        showTab('env') ? envPage : null,
        showTab('principle') ? principlePage : null,
        // 2026-11-16（用户 m03816）：原来自成一页的说明，现在挂在原理页最上面（WikiLink）。
        showTab('data') ? dataPage : null,
        showTab('feedback') ? feedbackPage : null,
        showTab('outing') ? outingPage : null,

        // 扫码浮层挂在最外面（不塞进设置页）：切页签时它要么还开着、要么已经关了，
        // 不能因为换了一页就留一张没人认领的码在宿主内存里。
        qrOverlay,
      )
    }

/**
 * 旧房检索：一句话找出它在哪几间旧房出现过，再按房间继续翻。
 *
 * 为什么单独一页签分片：设置页的「对话原文」已经有导入/导出/还原/自检，
 * 再并排一张房间表 + 搜索框会臃肿；这里只在点「旧房检索」时展开，
 * 设置页本身只多一颗按钮。（2026-12-09，用户 m03783）
 *
 * 房间名只在档案侧用（archive/rooms.json），不改宿主会话标题；搜到的行
 * 带房间 id，用户可以把 id 或名字告诉大肥鱼，让她用 her_archive 的
 * room / sessionId 继续翻。
 *
 * 状态属于 FishSection 里的 archivePanel；这里只收 panel/setPanel 参数，
 * 不引用组件内的局部变量（分片在模块顶层求值，拿不到 FishSection 的作用域）。
 */

// 搜索会同时有多个在飞（输入框回车不受 busy 限制）；只让最后一次响应落地，
// 否则慢的旧响应会把新结果盖掉。（2026-12-09，审计）
let archiveRoomSearchSeq = 0

function setArchiveRoom(setPanel, patch) {
  setPanel((p) => ({ ...p, ...patch }))
}

async function toggleRoomSearch(panel, setPanel) {
  if (panel.roomsOpen) {
    setArchiveRoom(setPanel, { roomsOpen: false })
    return
  }
  setArchiveRoom(setPanel, { roomsOpen: true, roomMsg: '' })
  // [] 也是 truthy：空过一次后收起再展开也要重拉，否则新导入的房永远不出现。
  if (!panel.roomTable?.length) await loadArchiveRooms(setPanel)
}

async function loadArchiveRooms(setPanel) {
  try {
    const r = await jget('/archive/rooms')
    setArchiveRoom(setPanel, {
      roomTable: Array.isArray(r?.rooms) ? r.rooms : [],
      roomEnabled: r?.enabled === true,
      roomFrames: Number(r?.frames) || 0,
    })
  } catch (e) {
    setArchiveRoom(setPanel, { roomMsg: `读取房间失败：${String(e?.message || e)}` })
  }
}

async function searchArchiveRooms(panel, setPanel) {
  const q = String(panel.roomQ || '').trim()
  const seq = ++archiveRoomSearchSeq
  setArchiveRoom(setPanel, { roomBusy: true, roomMsg: '', roomDrill: null })
  try {
    const r = await jget(`/archive/search?q=${encodeURIComponent(q)}&limit=30`)
    if (seq !== archiveRoomSearchSeq) return
    setArchiveRoom(setPanel, {
      roomBusy: false,
      roomRows: Array.isArray(r?.rows) ? r.rows : [],
      roomCounts: r?.roomCounts || {},
      roomHit: q,
      roomMsg: r?.ok === false ? String(r?.error || '搜索失败') : '',
    })
  } catch (e) {
    if (seq !== archiveRoomSearchSeq) return
    // 失败时别把上一次的结果留在下面：输入框已经是新词，旧行看起来像新结果。
    setArchiveRoom(setPanel, { roomBusy: false, roomRows: null, roomCounts: {}, roomHit: '', roomMsg: `搜索失败：${String(e?.message || e)}` })
  }
}

async function drillArchiveRoom(panel, setPanel, sessionId, offset = 0) {
  if (!sessionId) return
  setArchiveRoom(setPanel, { roomBusy: true, roomMsg: '' })
  try {
    const r = await jget(`/archive/search?q=${encodeURIComponent(panel.roomHit || '')}&sessionId=${encodeURIComponent(sessionId)}&limit=20&offset=${offset}`)
    setArchiveRoom(setPanel, {
      roomBusy: false,
      roomDrill: {
        sessionId,
        rows: Array.isArray(r?.rows) ? r.rows : [],
        total: Number(r?.total) || 0,
        offset: Number(r?.offset) || offset,
      },
    })
  } catch (e) {
    setArchiveRoom(setPanel, { roomBusy: false, roomMsg: `继续翻失败：${String(e?.message || e)}` })
  }
}

async function renameArchiveRoom(panel, setPanel, sessionId, name) {
  setArchiveRoom(setPanel, { roomBusy: true, roomMsg: '' })
  try {
    const r = await jpost('/archive/room-name', { sessionId, name: String(name || '') })
    if (!r?.ok) throw new Error(r?.error || '改名失败')
    setPanel((p) => {
      const drafts = { ...(p.roomDrafts || {}) }
      delete drafts[sessionId]
      return { ...p, roomBusy: false, roomDrafts: drafts }
    })
    await loadArchiveRooms(setPanel)
    // 重搜会清空提示：先搜完再把“改名成功”放回去；搜索失败时保留失败提示。
    if (panel.roomRows) await searchArchiveRooms(panel, setPanel)
    setPanel((p) => ({
      ...p,
      roomMsg: p.roomMsg?.startsWith('搜索失败') ? p.roomMsg : '名字改好了；检索结果和房间表都会用这个名。',
    }))
  } catch (e) {
    setArchiveRoom(setPanel, { roomBusy: false, roomMsg: `改名失败：${String(e?.message || e)}` })
  }
}

function archiveRoomTime(ts) {
  const n = Number(ts) || 0
  if (!n) return '时间不明'
  const d = new Date(n)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function ArchiveRoomRow({ room, busy, draft, onDraft, onRename }) {
  return h('div', { style: { padding: '6px 0', borderTop: '0.5px solid var(--dsw-alias-border-l2)' } },
    h('div', { className: 'row', style: { gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
      h('span', { style: { fontWeight: 500 } }, room.name || '未命名'),
      h('span', { className: 'hint' }, `${Number(room.frames) || 0} 条 · ${archiveRoomTime(room.lastAt)}`),
      h('code', { className: 'hint', style: { fontSize: '10px', wordBreak: 'break-all' }, title: '房间 id，可以直接告诉大肥鱼' }, room.sessionId)),
    h('div', { className: 'row', style: { gap: '6px', marginTop: '4px' } },
      h('input', { value: draft ?? String(room.name || ''), placeholder: S('给这间旧房起个名字（清空=自动名）'), onInput: (e) => onDraft(room.sessionId, e.target.value), style: { flex: '1', minWidth: '0' } }),
      h('button', { className: 'ghost', disabled: busy, onClick: () => onRename(room.sessionId, draft ?? String(room.name || '')) }, S('改名'))))
}

function ArchiveRoomGroup({ item, drill, busy, onDrill }) {
  const sid = item.sessionId
  const total = Number(item.total) || 0
  // 展开后只摆展开的这一页，别把上面已经摆过的 2 条再摆一遍；
  // offset 从服务端回执取，继续翻时接着往后，不再固定 offset=0。
  const rows = drill ? drill.rows : item.rows
  const offset = drill ? (Number(drill.offset) || 0) : 0
  const shown = offset + rows.length
  return h('div', { style: { margin: '8px 0', padding: '8px', background: 'rgba(127,127,127,.08)', borderRadius: '6px' } },
    h('div', { className: 'row', style: { gap: '8px', alignItems: 'baseline', flexWrap: 'wrap' } },
      h('span', { style: { fontWeight: 600 } }, item.name || '未命名旧房'),
      h('span', { className: 'hint' }, `${total} 条命中`),
      h('code', { className: 'hint', style: { fontSize: '10px', wordBreak: 'break-all' }, title: '房间 id' }, sid)),
    drill
      ? h('p', { className: 'hint' }, S(`这间房共 ${drill.total} 条；已看 ${shown} 条。`))
      : null,
    ...rows.map((r, i) => h('p', { key: r.id || i, className: 'hint', style: { margin: '4px 0' } },
      `${archiveRoomTime(r.ts)} ｜ ${r.excerpt || ''}`)),
    total > shown
      ? h('button', { className: 'ghost', disabled: busy, onClick: () => onDrill(sid, shown) }, S(`这间房还有 ${total - shown} 条`))
      : null)
}

function ArchiveRoomResults({ rows, counts, drill, busy, onDrill }) {
  if (!rows) return null
  if (!rows.length) return h('p', { className: 'hint' }, S('没搜到；换一个更具体的词，或者先确认旧会话已经导入。'))
  const groups = new Map()
  for (const r of rows) {
    const sid = String(r.sessionId || '')
    if (!sid) continue
    const g = groups.get(sid) || { sessionId: sid, name: r.room || '', rows: [] }
    if (g.rows.length < 2) g.rows.push(r)
    groups.set(sid, g)
  }
  return h('div', { style: { maxHeight: '320px', overflow: 'auto' } },
    ...[...groups.values()].map((g) => h(ArchiveRoomGroup, {
      key: g.sessionId,
      item: { ...g, total: Number(counts?.[g.sessionId]) || g.rows.length },
      drill: drill?.sessionId === g.sessionId ? drill : null,
      busy,
      onDrill,
    })))
}

async function clearArchiveData(panel, setPanel) {
  if (!panel.clearArmed) {
    setArchiveRoom(setPanel, { clearArmed: true, clearMsg: '' })
    return
  }
  setArchiveRoom(setPanel, { clearArmed: false, clearBusy: true, clearMsg: '' })
  try {
    const r = await jpost('/archive/clear', {})
    if (!r?.ok) throw new Error(r?.error || '清空失败')
    await loadArchiveRooms(setPanel)
    try {
      const usage = await jget('/archive/usage')
      setPanel((p) => ({ ...p, usage }))
    } catch { /* 占用读不到不影响清空结果 */ }
    setArchiveRoom(setPanel, {
      clearBusy: false,
      roomRows: null, roomCounts: {}, roomHit: '', roomDrill: null,
      roomMsg: `档案库已清空：删了 ${Number(r.frames) || 0} 帧、${Number(r.sessions) || 0} 间房。现在可以重新导入。`,
    })
  } catch (e) {
    setArchiveRoom(setPanel, { clearBusy: false, clearMsg: `清空失败：${String(e?.message || e)}` })
  }
}

/** 只在「原文来源=只用 trillion」且已经选定的时候收起本机档案入口；待选状态仍保留，免得用户没法切回本地。 */
function archiveRemoteOnly(panel) {
  const p = panel?.usage?.provider
  return p?.id === 'trillion' && !p?.needsChoice
}

function archiveProviderHint(panel) {
  if (archiveRemoteOnly(panel)) {
    return h('p', { className: 'hint', style: { margin: '4px 0 0' } },
      S('现在只读 trillion。导入、还原、清空已收起，因为它们只动本机 archive/，不会出现在 her_archive 结果里；切回「只用本地」或「两个都存」再操作本机档案。'))
  }
  if (panel?.usage?.provider?.duplicate) {
    return h('p', { className: 'hint', style: { margin: '4px 0 0' } },
      S('两个都存：本地继续记一份，trillion 自己也有一份。her_archive 仍只查本地，不合并两边结果；要查 trillion 的账本，把原文来源切到「只用 trillion」。'))
  }
  if (panel?.usage?.provider?.id !== 'trillion') return null
  return h('p', { className: 'hint', style: { margin: '4px 0 0' } },
    S('现在只读 trillion。下面「导入旧会话 / 还原 / 清空」动的是本机 archive/，不会出现在 her_archive 结果里；要翻本机旧档案，先切回「只用本地」。'))
}

function archiveClearView(panel, setPanel) {
  return h('div', { style: { margin: '2px 0 8px' } },
    panel.clearArmed
      ? h('div', { style: { padding: '8px 10px', border: '1px solid rgba(176,52,42,.35)', borderRadius: '6px', background: 'rgba(176,52,42,.06)' } },
          h('p', { className: 'hint', style: { margin: '0 0 6px', color: '#8a2b22' } },
            S('确认清空？会删掉档案里的全部原文帧、房间名、导入批次和跳过记录；设置和实时对话不动。清空后不能恢复，旧房要重新导入。')),
          h('div', { className: 'row', style: { gap: '6px', flexWrap: 'wrap' } },
            h('button', { className: 'ghost', disabled: panel.clearBusy, onClick: () => setArchiveRoom(setPanel, { clearArmed: false, clearMsg: '' }) }, S('取消')),
            h('button', {
              disabled: panel.clearBusy,
              style: { color: '#fff', background: '#b0342a', borderColor: '#b0342a' },
              onClick: () => clearArchiveData(panel, setPanel),
            }, S(panel.clearBusy ? '正在清空…' : '确认清空'))))
      : h('div', { className: 'row', style: { gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
          h('button', {
            className: 'ghost',
            style: { color: '#b0342a' },
            disabled: panel.clearBusy,
            onClick: () => clearArchiveData(panel, setPanel),
          }, S('清空档案库')),
          h('span', { className: 'hint' }, S('删掉全部原文和导入记录，保留设置；不能恢复。'))),
    panel.clearMsg ? h('p', { className: 'hint', style: { margin: '6px 0 0', color: '#8a2b22' } }, panel.clearMsg) : null)
}

function archiveRoomPanelView(panel, setPanel) {
  if (!panel.roomsOpen) return null
  const drill = panel.roomDrill || null
  return h('div', { style: { margin: '6px 0', padding: '8px', background: 'rgba(127,127,127,.06)', borderRadius: '6px' } },
    h('p', { className: 'hint', style: { margin: '0 0 6px' } },
      S('搜一句话，看看它出现在哪几间旧房。房间名只用在档案里，不动宿主会话标题；搜到后可以把房间名或 id 告诉大肥鱼，让她按这间房继续翻。')),
    h('div', { className: 'row', style: { gap: '6px', marginBottom: '6px' } },
      h('input', {
        placeholder: S('搜一句话（你说过或她说过）'),
        value: panel.roomQ || '',
        onInput: (e) => setArchiveRoom(setPanel, { roomQ: e.target.value }),
        onKeyDown: (e) => { if (e.key === 'Enter') searchArchiveRooms(panel, setPanel) },
        style: { flex: '1', minWidth: '0' },
      }),
      h('button', { className: 'ghost', disabled: panel.roomBusy, onClick: () => searchArchiveRooms(panel, setPanel) }, S('搜索'))),
    panel.roomMsg ? h('p', { className: 'hint', style: { margin: '4px 0' } }, panel.roomMsg) : null,
    h(ArchiveRoomResults, {
      rows: panel.roomRows,
      counts: panel.roomCounts,
      drill,
      busy: panel.roomBusy,
      onDrill: (sid, offset) => drillArchiveRoom(panel, setPanel, sid, offset),
    }),
    h('p', { className: 'hint', style: { margin: '10px 0 4px' } }, S('房间表（改完名字，检索结果和房间表都用新名字）')),
    h('div', { style: { maxHeight: '240px', overflow: 'auto' } },
      ...(panel.roomTable?.length
        ? panel.roomTable.map((room) => h(ArchiveRoomRow, {
            key: room.sessionId, room, busy: panel.roomBusy,
            draft: panel.roomDrafts?.[room.sessionId],
            onDraft: (sid, val) => setPanel((p) => ({ ...p, roomDrafts: { ...(p.roomDrafts || {}), [sid]: val } })),
            onRename: (sid, name) => renameArchiveRoom(panel, setPanel, sid, name),
          }))
        : [h('p', { className: 'hint', style: { margin: '2px 0' } },
            S(panel.roomEnabled === false
              ? '档案现在关着。设置里打开「记下对话原文」后，从这一轮起才会开始记，不补以前的对话。'
              : panel.roomFrames === 0
                ? '档案开着，但还没有记过一轮；从这一轮起才会开始记，不补以前的对话。要看旧会话得先导入。'
                : '还没有任何旧房；可能是还没导入旧会话。'))]
      )))
}

/**
 * 补当前这间房：把开档案之前、当前会话里还没进档案的轮次补一次。
 *
 * 为什么单独一页签分片：08 分片已经贴着 1000 行上限，这组逻辑又只在
 * 「对话原文」里用；抽出来以后 08 只留三处调用点。（2026-12-10，用户 m10251）
 *
 * 这些函数在模块作用域，拿不到 FishSection 里的 setAP/loadArchiveUsage；
 * 所以统一收 panel/setPanel，需要刷新占用就自己再取一次 /archive/usage。
 */

function archiveBackfillSet(setPanel, patch) {
  setPanel((p) => ({ ...p, ...patch }))
}

async function previewBackfillCurrent(panel, setPanel) {
  archiveBackfillSet(setPanel, { busy: true, msg: '正在数这间房还有多少轮没进档案…', backfillPreview: null })
  try {
    const r = await jpost('/archive/backfill-current', { dryRun: true })
    if (!r?.ok) {
      archiveBackfillSet(setPanel, { busy: false, msg: String(r?.error || '数不出来'), backfillPreview: null })
      return
    }
    const pending = Number(r.pending) || 0
    if (!pending) {
      archiveBackfillSet(setPanel, {
        busy: false,
        backfillPreview: null,
        msg: r.skipped ? '这间房已经补过了，或者旧帧没有宿主轮次可对齐，先不补。' : '这间房已经都在档案里了，没有要补的。',
      })
      return
    }
    archiveBackfillSet(setPanel, { busy: false, backfillPreview: r, msg: '' })
  } catch (e) {
    archiveBackfillSet(setPanel, { busy: false, msg: `数不出来：${String(e?.message || e)}`, backfillPreview: null })
  }
}

async function commitBackfillCurrent(panel, setPanel) {
  const n = Number(panel.backfillPreview?.pending) || 0
  if (!n) return
  archiveBackfillSet(setPanel, { busy: true, msg: `正在补当前这间房（${n} 轮）…` })
  try {
    const r = await jpost('/archive/backfill-current', { dryRun: false })
    if (r?.ok) {
      archiveBackfillSet(setPanel, { busy: false, backfillPreview: null, msg: `补好了：${Number(r.imported) || 0} 轮进档案。` })
      jget('/archive/usage').then((usage) => archiveBackfillSet(setPanel, { usage })).catch(() => {})
    } else {
      archiveBackfillSet(setPanel, { busy: false, msg: String(r?.error || '没补成') })
    }
  } catch (e) {
    archiveBackfillSet(setPanel, { busy: false, msg: `补写失败：${String(e?.message || e)}` })
  }
}

function cancelBackfillCurrent(setPanel) {
  archiveBackfillSet(setPanel, { backfillPreview: null, msg: '' })
}

function archiveBackfillToggle(panel, setPanel, onChange, ToggleWidget) {
  return ToggleWidget({
    label: S('打开档案时自动补当前这间房'),
    on: panel.backfillAuto === true,
    onChange: (v) => {
      archiveBackfillSet(setPanel, { backfillAuto: v })
      onChange(v)
    },
    hint: S('默认关。打开后，从关到开的那一刻把当前这间房之前没进档案的轮次补一次；只补当前房，群房仍按「群聊房也存原文」拦。之后的新对话会正常逐轮记。当前这间房你直接看上下文；换过房、上下文被压缩、或想翻别的房，再用 her_archive。'),
  })
}

function archiveBackfillButton(panel, setPanel, enabled) {
  return h('button', {
    className: 'ghost',
    disabled: panel.busy || !enabled,
    onClick: () => previewBackfillCurrent(panel, setPanel),
  }, S('补当前这间房'))
}

function archiveBackfillPreviewView(panel, setPanel) {
  if (!panel.backfillPreview) return null
  return h('div', { style: { margin: '6px 0', padding: '8px', background: 'rgba(127,127,127,.08)', borderRadius: '6px' } },
    h('p', { className: 'hint', style: { margin: '0 0 4px' } },
      `这间房还有 ${Number(panel.backfillPreview.pending) || 0} 轮没进档案（共 ${Number(panel.backfillPreview.total) || 0} 轮，已进 ${Number(panel.backfillPreview.skipped) || 0} 轮）。只补这一间，已经进过的不会重复。`),
    h('div', { className: 'row', style: { gap: '8px' } },
      h('button', { disabled: panel.busy, onClick: () => commitBackfillCurrent(panel, setPanel) }, S('确认补进来')),
      h('button', { className: 'ghost', disabled: panel.busy, onClick: () => cancelBackfillCurrent(setPanel) }, S('先不补'))))
}

    // ---------------------------------------------------------------- 会话压力（对话页）
    // 2026-11-17（用户 m02719）：压力入口从设置页搬到对话页——会话头部一个小胶囊，
    // 点开是迷你面板；另有「压力」页签放稍微完整一点的表。按工作区过滤由服务端做，
    // 不是她这间房的会话返回 not-fish，这里什么都不渲染。
    function pressureK(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return '—'
      if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
      if (n >= 1e3) return `${Math.round(n / 1e3)}k`
      return String(Math.round(n))
    }

    function pressureTone(score) {
      const n = Number(score)
      if (!Number.isFinite(n)) return 'var(--dsh-text-dim, #8a8a8a)'
      if (n >= 85) return 'var(--dsh-danger, #d9534f)'
      if (n >= 70) return 'var(--dsh-warning, #c9973f)'
      return 'var(--dsh-success, #3f9e63)'
    }

    // 逐轮曲线的分要在浏览器里现算：服务端 live 只给当前这一轮的总分。
    // 公式与 lib/session-pressure.js 的 pressureScore 保持一致（2026-11-18 真机点开胶囊消失）。
    function pressureScore(tokens, threshold) {
      if (!Number.isFinite(tokens) || tokens < 0 || !Number.isFinite(threshold) || threshold <= 0) return null
      return Math.min(100, 100 * tokens / threshold)
    }

    // 不再定时轮询（2026-11-18 用户 m03880）：挂载取一次、打开弹层取一次（带 composite）、
    // 页面重新可见时取一次；房外会话在服务端就是 not-fish，前端也不会去问别的房间。
    function usePressure(sessionId, active) {
      const [data, setData] = useState(null)
      const [failed, setFailed] = useState(false)
      const [tick, setTick] = useState(0)
      useEffect(() => {
        if (!sessionId) return undefined
        let alive = true
        let timer = null
        let attempts = 0
        const run = async () => {
          try {
            const q = `session=${encodeURIComponent(sessionId)}${active ? '&composite=1' : '&light=1'}`
            const next = await jget(`/session-pressure?${q}`)
            if (!alive) return
            setData(next)
            setFailed(false)
            // 服务端第一次常常还在算（availability=pending）。只在这段时间里短轮询，
            // 算完就停；不做常驻定时器（2026-11-18 用户反馈胶囊要等点击才出现）。
            if (next?.availability === 'pending' && attempts < 8) {
              attempts += 1
              timer = setTimeout(() => { void run() }, 1500)
            }
          } catch {
            if (alive) setFailed(true)
          }
        }
        void run()
        const onVisible = () => { if (typeof document !== 'undefined' && document.visibilityState === 'visible') void run() }
        if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisible)
        return () => {
          alive = false
          if (timer) clearTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisible)
        }
      }, [sessionId, active, tick])
      return [data, failed, () => setTick(n => n + 1)]
    }

    function pressureMiniRows(data) {
      const rows = data?.usage?.roundDiagnostics ?? []
      return rows.slice(-6).map(row => h('div', {
        key: String(row.turn),
        style: { display: 'flex', justifyContent: 'space-between', gap: '8px', fontSize: '12px', opacity: 0.85 },
      },
        h('span', null, `第 ${row.turn} 轮`),
        h('span', null, `输入 ${pressureK(row.input)} · 输出 ${pressureK(row.output)}`)))
    }

    // 宿主的主题变量不保证凑齐（深色下 --dsh-surface 有、--dsh-text 未必有），
    // 这里看页面正文文字颜色的明暗判断深浅，再把一整套面板颜色从根上传下去。
    function pressurePalette(el) {
      let dark = false
      try {
        const probe = (typeof document !== 'undefined' && document.body) || el
        const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(String(getComputedStyle(probe).color || ''))
        if (m) dark = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255 > 0.5
      } catch { /* 取不到样式就按浅色面板兜底 */ }
      return dark
        ? { surface: '#1f2023', text: '#ececef', dim: '#a1a1aa', border: 'rgba(255,255,255,.14)', chip: 'rgba(255,255,255,.07)' }
        : { surface: '#ffffff', text: '#1d1d1f', dim: '#6b7280', border: 'rgba(0,0,0,.12)', chip: 'rgba(0,0,0,.045)' }
    }

    function PressureChip(props) {
      const sessionId = props?.sessionId ?? props?.session?.id ?? props?.session?.header?.id
      const [open, setOpen] = useState(false)
      const [data, failed, reload] = usePressure(sessionId, open)
      const [anchor, setAnchor] = useState(null)
      const [palette, setPalette] = useState(pressurePalette(null))
      const [tab, setTab] = useState('current')
      const [hidden, setHidden] = useState([])
      // 手动换房（2026-11-18，用户 m02113 / m02215）：先点「换一间…」，就地问一遍，
      // 把后果写清再动手；误触只会停在问这一句，不会真的换。
      const [rotateAsk, setRotateAsk] = useState(false)
      const [rotateBusy, setRotateBusy] = useState(false)
      const [rotateNote, setRotateNote] = useState('')
      const [rotateErr, setRotateErr] = useState('')
      const boxRef = useRef(null)
      const dlgRef = useRef(null)
      // 用原生 dialog 的 top layer：标题栏的祖先可能 overflow:hidden 或有 transform，
      // 弹层挂在里面会被裁掉（2026-11-17 真机只看到一个阴影框）。
      useEffect(() => {
        const dlg = dlgRef.current
        if (!dlg) return
        if (open && !dlg.open) { try { dlg.showModal() } catch { /* 老内核没有 showModal 就退回普通定位 */ } }
        if (!open && dlg.open) dlg.close()
      }, [open])
      // 自己的遮罩自己定：宿主可能给所有 dialog 配了深色 backdrop，会盖住弹层。
      useEffect(() => {
        if (!open) return
        const id = 'dsh-fish-pressure-dialog-css'
        if (!document.getElementById(id)) {
          const st = document.createElement('style')
          st.id = id
          st.textContent = '.pressure-dialog::backdrop{background:transparent}'
          document.head.appendChild(st)
        }
      }, [open])
      if (!sessionId) return null
      const availability = data?.availability
      // 房外/无会话才隐藏（用户 m02888）。还在算（pending）也要先把胶囊摆出来，
      // 否则切进对话时看起来「默认不显示」，得等一次点击触发重渲染才冒出来（2026-11-18 用户反馈）。
      if (availability === 'not-fish' || availability === 'no-session') return null
      const score = pressureScoreOf(data)
      const label = Number.isFinite(score) ? String(Math.round(score)) : (failed ? '压力 —' : '压力 …')
      const toggle = (ev) => {
        if (open) { setOpen(false); return }
        const rect = ev.currentTarget.getBoundingClientRect()
        setPalette(pressurePalette(ev.currentTarget))
        setAnchor({
          top: Math.round(rect.bottom + 6),
          right: Math.max(8, Math.round(window.innerWidth - rect.right)),
        })
        setOpen(true)
      }
      // 换房的后果就这几条，说清再让他点第二个按钮。她正在说话时服务端会回 409，
      // 这里把那句话直接摆出来（不吞掉，也不假装换好了）。
      const doRotate = async () => {
        if (rotateBusy) return
        setRotateBusy(true)
        setRotateErr('')
        try {
          const r = await jpost('/home/rotate', { confirm: 'rotate', from: sessionId })
          setRotateAsk(false)
          setRotateNote(String(r?.note ?? S('换好了。')))
        } catch (e) {
          setRotateErr(String(e?.message || e || S('没换成。')))
        } finally {
          setRotateBusy(false)
        }
      }
      const rotateAskBox = rotateAsk ? h('div', {
        style: {
          border: '1px solid ' + palette.border, borderRadius: '8px',
          padding: '10px 12px', marginBottom: '10px', background: 'var(--pf-chip)',
          fontSize: '12.5px', lineHeight: '19px',
        },
      },
        h('div', { style: { fontWeight: 500, marginBottom: '4px' } }, S('要换一间吗？先看清会发生什么：')),
        h('div', null, S('· 现在这一间会改名留档（叫「跟大肥鱼说话·…之前」），不删，侧栏里还能翻到。')),
        h('div', null, S('· 新的一间是空的，只带一页「上次停在这」——她记的事、便条、日记都还在，不跟着换。')),
        h('div', null, S('· 轮数从 0 重新数；她这轮还没说完的话不会丢，会留在旧的那一间里。')),
        h('div', null, S('· 换完会叫她一声；侧栏里等她说出第一句才出现。')),
        rotateErr ? h('div', { style: { marginTop: '6px', color: '#d9534f' } }, rotateErr) : null,
        h('div', { style: { display: 'flex', gap: '8px', marginTop: '8px' } },
          h('button', {
            type: 'button',
            onClick: doRotate,
            disabled: rotateBusy,
            style: {
              fontSize: '12px', padding: '4px 12px', borderRadius: '6px', cursor: rotateBusy ? 'default' : 'pointer',
              border: '1px solid ' + palette.border, background: 'transparent', color: palette.text,
            },
          }, rotateBusy ? S('换着…') : S('换一间')),
          h('button', {
            type: 'button',
            onClick: () => { setRotateAsk(false); setRotateErr('') },
            style: { fontSize: '12px', padding: '4px 12px', borderRadius: '6px', border: 'none', background: 'transparent', color: palette.dim, cursor: 'pointer' },
          }, S('先不换'))))
        : null
      const rotateDoneBox = rotateNote ? h('div', {
        style: {
          border: '1px solid ' + palette.border, borderRadius: '8px', padding: '9px 12px',
          marginBottom: '10px', fontSize: '12.5px', lineHeight: '19px',
        },
      },
        h('div', null, rotateNote),
        h('button', {
          type: 'button',
          onClick: () => { setRotateNote(''); setOpen(false) },
          style: { marginTop: '6px', fontSize: '12px', padding: '3px 10px', borderRadius: '6px', border: '1px solid ' + palette.border, background: 'transparent', color: palette.text, cursor: 'pointer' },
        }, S('知道了'))) : null
      return h('div', { ref: boxRef, style: { position: 'relative', display: 'inline-flex' } },
        h('button', {
          type: 'button',
          title: S('这间对话的上下文占用；点一下看细一点'),
          onClick: toggle,
          style: {
            display: 'inline-flex', alignItems: 'center', gap: '5px',
            padding: '2px 9px', borderRadius: '999px', fontSize: '12px', lineHeight: '18px',
            border: '1px solid var(--dsh-border, #3a3a3a)', background: 'transparent',
            color: pressureTone(score), cursor: 'pointer',
          },
        },
          h('span', { style: { width: '6px', height: '6px', borderRadius: '999px', background: pressureTone(score) } }),
          label),
        open && anchor ? h('dialog', {
          ref: dlgRef,
          className: 'pressure-dialog',
          onClose: () => setOpen(false),
          onPointerDown: (ev) => { if (ev.target === ev.currentTarget) setOpen(false) },
          style: {
            position: 'fixed', top: anchor.top + 'px', right: anchor.right + 'px', left: 'auto', bottom: 'auto',
            margin: 0, padding: 0, border: 'none', background: 'transparent', color: 'inherit',
            maxWidth: 'none', maxHeight: 'none', width: '520px', overflow: 'visible',
          },
        }, h('div', {
          style: {
            width: '520px', maxWidth: 'calc(100vw - 32px)', maxHeight: '80vh', overflowY: 'auto',
            padding: '14px 16px', borderRadius: '10px', textAlign: 'left',
            background: palette.surface, color: palette.text,
            border: '1px solid ' + palette.border,
            boxShadow: '0 12px 32px rgba(0,0,0,.35)',
            // 面板内部的 .hint / 边框等继续读宿主变量，这里把它们固定成当前主题的一套值。
            '--dsh-surface': palette.surface,
            '--dsh-text': palette.text,
            '--dsh-text-dim': palette.dim,
            '--dsh-border': palette.border,
            '--pf-surface': palette.surface, '--pf-text': palette.text, '--pf-dim': palette.dim,
            '--pf-line': palette.border, '--pf-chip': palette.chip,
          },
        }, rotateAskBox, rotateDoneBox, pressureReport({
          data: data, failed: failed, reload: reload, tab: tab, setTab: setTab, hidden: hidden, setHidden: setHidden,
          // 只有胶囊弹层里给这个入口；「压力」页签是另一处渲染，不带换房按钮。
          onRotate: () => { setRotateAsk(true); setRotateNote(''); setRotateErr('') },
        }))) : null)
    }

    // 综合分：A/B/C 三种加权公式的平均（PR #148，2026-11-18 用户 m04025）。
    // 缺了才退回上下文占用，保证老数据也能显示。
    function pressureScoreOf(data) {
      // Number(null) 是 0：空值必须先挡掉，否则「还没算出来」会被显示成 0 分（2026-11-18 用户报 0 分）。
      const raw = data?.compositeAverage
      const average = raw == null ? NaN : Number(raw)
      if (Number.isFinite(average)) return average
      const live = data?.live?.score
      return live == null ? NaN : (Number.isFinite(Number(live)) ? Number(live) : NaN)
    }

    function pressureAdvice(data) {
      const score = pressureScoreOf(data)
      if (!Number.isFinite(score)) return null
      if (score >= 95) return S('这一段快到顶了：聊完这轮就换个房间吧。')
      if (score >= 85) return S('还能再聊几轮，但可以开始想换房间了。')
      if (score >= 70) return S('还够用，不过已经过半，别把一整个长任务都堆在这一间。')
      return S('还很空，这间房可以继续用。')
    }

    // 第一屏的结论：只看综合分落点，说人话（用户 m03303 要「直观告诉要不要换对话」）。
    function pressureVerdict(score) {
      const n = Number(score)
      if (!Number.isFinite(n)) return { title: S('数据还不够'), tone: '#8a8a8a', hint: S('再聊几轮才有对照。') }
      if (n >= 95) return { title: S('该换房间了'), tone: '#d9534f', hint: S('这一段基本装满，换一间接着聊。') }
      if (n >= 85) return { title: S('准备换房'), tone: '#e08a1e', hint: S('还能再聊几轮，可以先想好下一句在哪儿说。') }
      if (n >= 70) return { title: S('还够用，但过半了'), tone: '#b58a00', hint: S('别把一整个长任务都堆在这一间。') }
      return { title: S('还很空'), tone: '#3a9d5d', hint: S('这间房可以继续用。') }
    }

    function pressureBar(pct, tone) {
      const width = Math.max(0, Math.min(100, Number(pct) || 0))
      return h('div', { style: { height: '6px', borderRadius: '999px', background: 'rgba(128,128,128,.22)', overflow: 'hidden' } },
        h('div', { style: { width: width + '%', height: '100%', background: tone, borderRadius: '999px' } }))
    }

    // 分页式完整报表（用户 m03375）：当前 / 历史 / 指标 / 计算 四个页签。
    function pressureReport(props) {
      const { data, failed, reload, tab, setTab, hidden, setHidden, onRotate } = props
      // 一套自己的排版尺度：正文 12.5、次要说明 11.5、标题 13、数字 15；不再混用 11/12/15 的随机组合。
      const section = (title, extra) => h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: '8px',
          padding: '7px 10px', borderRadius: '7px',
          background: 'var(--pf-chip)', marginBottom: '6px',
        },
      },
        h('span', { style: { fontSize: '12px', fontWeight: 500, letterSpacing: '.01em' } }, title),
        extra != null ? h('span', { style: { marginLeft: 'auto', fontSize: '11px', color: 'var(--pf-dim)' } }, extra) : null)
      const table = (headers, list) => h('div', { style: { overflowX: 'auto' } },
        h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
          h('thead', null, h('tr', null, ...headers.map(name => h('th', {
            key: name,
            style: {
              textAlign: 'left', padding: '6px 8px', fontSize: '11.5px', fontWeight: 500,
              color: 'var(--pf-dim)', background: 'var(--pf-chip)',
              whiteSpace: 'nowrap', borderBottom: '1px solid var(--pf-line)',
            },
          }, name)))),
          h('tbody', null, ...list.map((row, i) => h('tr', { key: String(i) },
            ...row.map((cell, j) => h('td', {
              key: String(j),
              style: {
                padding: '6px 8px', fontSize: '12.5px', borderBottom: '1px solid var(--pf-line)',
                whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums',
              },
            }, cell)))))))
      // 第三参是悬停说明：账面上有两套「轮数」，口径不同，别让它们看起来像同一个数。
      const stat = (label, value, title = '') => h('div', {
        key: label,
        title,
        style: { padding: '8px 10px', borderRadius: '8px', background: 'var(--pf-chip)' },
      },
        h('div', { style: { fontSize: '11px', color: 'var(--pf-dim)' } }, label),
        h('div', { style: { fontSize: '15px', fontWeight: 600, marginTop: '2px', fontVariantNumeric: 'tabular-nums' } }, value))
      if (failed || data?.availability === 'unavailable') {
        return h('div', null,
          h('p', { className: 'hint' }, S('这次没读到压力数据。不是坏了，再试一次。')),
          h('button', { onClick: () => reload() }, S('重新读')))
      }
      if (!data) return h('div', { className: 'hint' }, S('正在算这一轮的压力……'))
      const score = pressureScoreOf(data)
      const tone = pressureTone(score)
      const verdict = pressureVerdict(score)
      const windowSize = Number(data?.live?.contextWindow)
      const tokens = Number(data?.live?.tokens)
      const ratio = windowSize > 0 && Number.isFinite(tokens) ? Math.max(0, Math.min(100, tokens / windowSize * 100)) : null
      const usage = data?.usage ?? {}
      const usageRows = usage.roundDiagnostics ?? []
      const last = usageRows.at(-1)
      const history = usage.history ?? []
      const tools = (data?.tools ?? []).slice(0, 8)
      const growth = (data?.growth ?? []).slice(0, 8)
      const allFactors = data?.load?.factors ?? []
      const ref = usage.reference ?? {}
      const requestsTotal = usageRows.reduce((sum, row) => sum + (Number(row.requests) || 0), 0)
      const toolErrorsTotal = usageRows.reduce((sum, row) => sum + (Number(row.toolErrors) || 0), 0)
      const completedRounds = usageRows.filter(row => Number(row.requests) > 0).length
      // 走势用每轮开头那一次请求的输入量 ÷ 当轮窗口：这才是「聊到这一轮时上下文占了多少」。
      const series = usageRows.map(row => {
        // 老会话不一定记着当轮窗口/首请求输入（2026-11-18 用户反馈图一直空）：
        // 窗口退回当前 live 的 contextWindow，首请求退回该轮总输入，保证曲线能画出来。
        const liveWindow = Number(data?.live?.contextWindow)
        const win = Number(row.window) || (liveWindow > 0 ? liveWindow : NaN)
        const firstRaw = Number(row.first)
        const first = Number.isFinite(firstRaw) ? firstRaw : Number(row.input)
        if (!Number.isFinite(win) || win <= 0 || !Number.isFinite(first)) return null
        return { turn: row.turn, pct: Math.max(0, Math.min(100, first / win * 100)) }
      }).filter(Boolean)
      const chartH = 88
      const chartW = 260
      const plot = series.length > 1
        ? h('svg', {
          viewBox: `0 0 ${chartW} ${chartH}`, preserveAspectRatio: 'none',
          style: { width: '100%', height: chartH + 'px', display: 'block', color: tone },
        },
          [70, 85, 100].map(level => h('line', {
            key: String(level), x1: 0, x2: chartW,
            y1: 78 - level / 100 * 68, y2: 78 - level / 100 * 68,
            stroke: 'currentColor', opacity: 0.16, strokeDasharray: '3 3',
          })),
          h('path', {
            fill: 'currentColor', opacity: 0.1,
            d: `M0,78 L${series.map((row, i) => `${(i / (series.length - 1)) * chartW},${78 - row.pct / 100 * 68}`).join(' L')} L${chartW},78 Z`,
          }),
          h('polyline', {
            fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', strokeLinecap: 'round',
            points: series.map((row, i) => `${(i / (series.length - 1)) * chartW},${78 - row.pct / 100 * 68}`).join(' '),
          }),
          h('circle', {
            cx: chartW, cy: 78 - series.at(-1).pct / 100 * 68, r: 2.4, fill: 'currentColor',
          }))
        : h('div', { style: { fontSize: '12px', color: 'var(--pf-dim)' } },
          series.length ? S('只有一轮，够画一个点，还不够成走势。') : S('还没有留下每轮的上下文记录。'))
      const headline = h('div', { style: { display: 'grid', gap: '10px' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '6px' } },
            h('span', { style: { fontSize: '30px', lineHeight: '32px', fontWeight: 600, color: tone } },
              Number.isFinite(score) ? String(Math.round(score)) : '—'),
            h('span', { style: { fontSize: '12px', color: 'var(--pf-dim)' } }, S('分 · 越高越重'))),
          h('span', {
            style: {
              marginLeft: 'auto', padding: '3px 10px', borderRadius: '999px',
              fontSize: '11.5px', color: verdict.tone, background: 'var(--pf-chip)',
              border: '1px solid ' + verdict.tone, whiteSpace: 'nowrap',
            },
          }, verdict.title),
          h('button', {
            onClick: () => reload(),
            style: {
              fontSize: '11.5px', background: 'transparent', border: '1px solid var(--pf-line)',
              color: 'var(--pf-dim)', borderRadius: '6px', padding: '3px 8px', cursor: 'pointer',
            },
          }, S('刷新')),
          // 手动换房（2026-11-18，用户 m02113 / m02215）：入口就在「这间装到哪了」旁边，
          // 因为「该换房间了」这句提示本来就出现在这里。点开的是就地确认，不是 native confirm：
          // 弹层本身已经是 native dialog，再叠一层系统框在深色主题里很难看，也说不清后果。
          onRotate ? h('button', {
            onClick: onRotate,
            title: S('换一条新会话接着聊；旧的那条改名留档，不删'),
            style: {
              fontSize: '11.5px',
              background: 'transparent',
              border: '1px solid ' + (Number(score) >= 85 ? tone : 'var(--pf-line)'),
              color: Number(score) >= 85 ? tone : 'var(--pf-dim)',
              borderRadius: '6px', padding: '3px 8px', cursor: 'pointer',
            },
          }, S('换一间…')) : null),
        h('div', { style: { fontSize: '13px', fontWeight: 400, lineHeight: '19px' } }, verdict.hint),
        // 上一次压缩压掉了多少、压完还剩多少（2026-11-29，外部报告 B8）。
        // 只在真压过的会话里出现；「保留」只有 tokenMeter 配到才说量到，否则说没测到。
        data?.lastCompaction ? h('div', { style: { fontSize: '12px', color: 'var(--pf-dim)', lineHeight: '18px' } },
          h('div', null, '上一次压缩' + (data.lastCompaction.manual ? '（手动 /compact）' : '') + '：'
            + ([data.lastCompaction.count != null ? data.lastCompaction.count + ' 条历史' : null,
              data.lastCompaction.shadowed != null ? pressureK(data.lastCompaction.shadowed) + ' Token' : null,
            ].filter(Boolean).join(' · ') || '数字没留下')),
          h('div', null, data.lastCompaction.retained != null
            ? '压完量到 ' + pressureK(data.lastCompaction.after) + ' Token（压缩前 ' + pressureK(data.lastCompaction.before)
              + '，剩 ' + Math.round(data.lastCompaction.retained * 100) + '%）'
            : data.lastCompaction.nextInput?.tokens != null
              ? '压完下一轮开头请求 ' + pressureK(data.lastCompaction.nextInput.tokens) + ' Token（含那一轮新说的话，不是净剩下）'
              : '压完剩多少宿主没留这个数，没测到'),
          h('div', null, '手动 /compact 与自动压缩走同一后端、同一档留尾，不是手动就更狠；身份段每轮现算，不受影响。')) : null,
        h('div', { style: { display: 'grid', gap: '5px' } },
          h('div', { style: { height: '6px', borderRadius: '999px', background: 'var(--pf-chip)', overflow: 'hidden' } },
            h('div', { style: { width: Math.round(ratio ?? 0) + '%', height: '100%', background: tone, borderRadius: '999px' } })),
          h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--pf-dim)' } },
            h('span', null, ratio === null ? S('上下文占用未知') : `上下文已用 ${Math.round(ratio)}%`),
            h('span', null, `${pressureK(tokens)} / ${pressureK(windowSize)} Token`))),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '6px' } },
          stat(S('完成轮'), String(completedRounds || usageRows.length),
            S('这条会话里跑完的模型轮数，含她主动开口、定时唤醒的轮次。设置页那句「N / 120 轮」只数你说话的轮数，两个不是同一个数。')),
          stat(S('样本'), ref.count ? String(ref.count) : S('不足')),
          stat(S('请求'), String(requestsTotal)),
          stat(S('报错'), String(toolErrorsTotal))))
      // 第一屏给「历史同轮中位数」（2026-11-18 用户 m03803）：直接回答「这一轮比过去同轮重还是轻」。
      const medianLine = (() => {
        const mp = data?.medianPoint
        if (!mp) return h('div', { style: { fontSize: '12px', color: 'var(--pf-dim)' } },
          S('历史同轮中位数还没有样本：这版开始每轮记录，攒几轮就能对照。'))
        const nowPct = ratio === null ? null : Math.round(ratio)
        const diff = nowPct === null ? null : nowPct - Math.round(mp.pct)
        const kind = mp.n >= 10 ? S('中位数') : S('参考')
        const tail = nowPct === null ? ''
          : diff === 0 ? S('，和它差不多')
            : diff > 0 ? `，比它高 ${diff} 个百分点`
              : `，比它低 ${-diff} 个百分点`
        return h('div', { style: { fontSize: '12px', color: 'var(--pf-text)', lineHeight: '19px' } },
          `第 ${mp.turn} 轮历史${kind} ${mp.pct}%（样本 ${mp.n} 次）· 你现在 ${nowPct === null ? '—' : nowPct + '%'}${tail}`)
      })()
      // 被中断的轮不记用量，但明说一句，别让人以为漏数了（2026-11-18 用户 m03880）。
      const interrupted = Number(data?.interruptedRounds) || 0
      const interruptedLine = interrupted
        ? h('div', { style: { fontSize: '12px', color: 'var(--pf-dim)' } },
          `其中 ${interrupted} 轮被中断，没有记录。`)
        : null
      const currentView = h('div', { style: { display: 'grid', gap: '14px' } },
        medianLine,
        interruptedLine,
        h('div', null,
          section(S('上下文占用走势'), S('虚线 70 / 85 / 100')),
          plot,
          h('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--pf-dim)', marginTop: '2px' } },
            h('span', null, series.length ? `第 ${series[0].turn} 轮` : ''),
            h('span', null, series.length ? `第 ${series.at(-1).turn} 轮` : ''))),
        growth.length ? h('div', null,
          section(S('增长最大的轮次')),
          table([S('轮次'), S('净增长'), S('轮末 Token'), S('请求')],
            growth.map(row => [`第 ${row.turn} 轮`, row.delta != null ? '+' + pressureK(row.delta) : '—', pressureK(row.tokens), String(row.requests ?? '—')]))) : null,
        tools.length ? h('div', null,
          section(S('工具结果长期残留')),
          table([S('工具'), S('累计 Token'), S('调用')],
            tools.map(row => [row.name, pressureK(row.tokens), String(row.calls ?? '—')]))) : null,
        usageRows.length ? h('div', null,
          section(S('逐轮明细'), S('最近 12 轮')),
          table([S('轮次'), S('输入'), S('输出'), S('请求'), S('重试')],
            usageRows.slice(-12).reverse().map(row => [`第 ${row.turn} 轮`, pressureK(row.input), pressureK(row.output), String(row.requests ?? '—'), String(row.attempts ?? '—')]))) : null)
      const historyView = h('div', { style: { display: 'grid', gap: '12px' } },
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px' } },
          stat(S('参考样本'), ref.count ? String(ref.count) : S('不足')),
          stat('P90', ref.p90 != null ? pressureK(ref.p90) : '—'),
          stat(S('历史会话'), String(history.length))),
        ref.count && ref.count >= 10 ? null
          : h('div', { className: 'hint' }, S('历史样本要凑够 10 个完整用量的轮次才给对照；现在还不够，所以只报这间房自己的数。')),
        history.length ? table([S('会话'), S('状态'), S('轮数')],
          history.slice(0, 10).map(row => [row.title || S('未命名会话'), row.status ?? '—', String(row.count ?? row.turns ?? '—')]))
          : h('div', { className: 'hint' }, S('还没有可以对照的历史会话。')),
        h('div', { className: 'hint' }, S('只统计这间房的会话；别的房间与子代理不参与。')))
      const factorsView = h('div', { style: { display: 'grid', gap: '10px' } },
        h('div', { className: 'hint' }, S('勾选只影响这张表显示哪几项；分数仍按七项固定权重算。')),
        ...allFactors.map(factor => {
          const on = !hidden.includes(factor.id)
          const cur = Number(factor.current)
          const base = Number(factor.baseline)
          const span = Math.max(1, Number.isFinite(cur) ? cur : 0, Number.isFinite(base) ? base : 0)
          return h('div', { key: factor.id, style: { display: 'grid', gap: '5px', opacity: factor.available ? 1 : 0.55 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px' } },
              h('input', {
                type: 'checkbox', checked: on,
                onChange: () => setHidden(prev => on ? [...prev, factor.id] : prev.filter(id => id !== factor.id)),
              }),
              h('span', { style: { fontWeight: 500 } }, `${factor.label ?? factor.id} · ${factor.weight}%`),
              h('span', { style: { marginLeft: 'auto', fontSize: '11.5px', color: 'var(--pf-dim)' } },
                `${Number.isFinite(cur) ? Math.round(cur) : '—'} / ${Number.isFinite(base) ? Math.round(base) : '—'}${factor.provisional ? S(' · 样本少') : ''}`)),
            on ? h('div', { style: { position: 'relative', height: '5px', borderRadius: '999px', background: 'var(--pf-chip)' } },
              h('div', { style: { width: Math.min(100, (Number.isFinite(cur) ? cur : 0) / span * 100) + '%', height: '100%', borderRadius: '999px', background: tone, opacity: 0.85 } }),
              Number.isFinite(base) ? h('div', {
                style: {
                  position: 'absolute', top: '-2px', bottom: '-2px',
                  left: Math.min(100, base / span * 100) + '%', width: '1px',
                  background: 'currentColor', opacity: 0.5,
                },
              }) : null) : null)
        }))
      const calcView = h('div', { style: { display: 'grid', gap: '9px', fontSize: '12.5px', lineHeight: '1.7', color: 'var(--pf-dim)' } },
        h('p', null, S('最上面那个分数是综合负担：容量、请求、结构三项各算一遍。A 按固定权重相加；B 把三项当风险相乘；C 以容量为主、再用请求和结构修正。三种取平均，0 最轻、100 满格。')),
        h('p', null, S('三项看什么：容量是窗口现在占了多少；请求是每轮重放相对窗口有多重、缓存省了多少、输出占多少；结构是工具结果堆了多少、重复可见多少、重试报错多不多。')),
        h('p', null, S('分数段：20 以下很轻，随便聊；20–50 正常、还能装；50–75 开始变重，长任务最好拆开；85 以上该准备换房间；95 以上聊完这轮就换。')),
        h('p', null, S('这个分不跟历史比。指标页那七项才跟历史同轮中位数比；样本不到 10 个只当参考，不到 3 个不报。')),
        h('p', null, S('数据来自每轮模型实报的 Token；压缩次数只统计宿主事件流里能看到的，别的压缩插件不对外暴露。')),
        h('p', null, S('只读统计：不改对话，也不写事件流。')))
      const tabs = [['current', S('当前')], ['history', S('历史')], ['factors', S('指标')], ['calc', S('计算')]]
      return h('div', { style: { display: 'grid', gap: '14px' } },
        headline,
        h('div', { style: { display: 'flex', gap: '18px', borderBottom: '1px solid var(--pf-line)' } },
          ...tabs.map(([id, label]) => h('button', {
            key: id, type: 'button', onClick: () => setTab(id),
            style: {
              padding: '6px 0 7px', fontSize: '12.5px', background: 'transparent', cursor: 'pointer',
              color: 'inherit', border: 'none',
              borderBottom: tab === id ? '2px solid ' + tone : '2px solid transparent',
              color: tab === id ? tone : 'var(--pf-dim)',
              fontWeight: tab === id ? 500 : 400,
            },
          }, label))),
        tab === 'current' ? currentView : tab === 'history' ? historyView : tab === 'factors' ? factorsView : calcView)
    }
    // ---------------------------------------------------------------- 挂载
    const inject = ['slots']
    const NAMES = { nav: '大肥鱼' }

    function apply(ctx) {
      ctx.effect(
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              { name: 'settings.section', id: NS, order: 7, label: () => NAMES.nav },
              FishSection,
            ),
            'dsh-fish: settings section',
          ),
        'dsh-fish: settings section',
      )
      // 对话页的常驻入口（2026-11-17，用户 m02719）：会话头部小胶囊 + 压力页签。
      // 两边共用同一份 /session-pressure?session=… 数据；非她这间房的会话服务端返回 not-fish，组件直接不渲染。
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.session.header.actions', () =>
            ctx.slots.register(
              { name: 'conversation.session.header.actions', id: 'pressure-chip', order: 20 },
              PressureChip,
            ),
            'dsh-fish: pressure chip',
          ),
        'dsh-fish: pressure chip',
      )
      // 没有页签：页签会被宿主给每个会话都列出来，没法按会话隐藏（用户 m02888）。
      // 压力入口只留小胶囊，点开的弹层里是完整内容；非她这间房时胶囊本身不渲染。
    }

    exports.apply = apply
    exports.inject = inject
    exports.FishSection = FishSection
    return module.exports
  },
})
