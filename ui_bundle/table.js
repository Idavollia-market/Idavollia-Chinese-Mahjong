/** 竹影茶楼。仅消费当前查看者投影，所有动作都取自规则插件的白名单。 */
;(() => {
  'use strict'
  const $ = (s) => document.querySelector(s)
  const stage = $('#stage'),
    table = $('#table'),
    overlay = $('#overlay')
  const opt = {
    sort: true,
    win: false,
    skip: false,
    draw: false,
    sound: true,
    pause: true,
    reduced: false,
    speed: 1,
  }
  const labels = {
    sort: '自动理牌',
    win: '预选胡牌',
    skip: '预选过牌',
    draw: '预选摸打',
    sound: '牌桌音效',
    pause: '拟真停顿',
    reduced: '减少动态效果',
  }
  const icons = {
    book: 'M12 6Q7 2 2 5V20Q7 17 12 21Q17 17 22 20V5Q17 2 12 6V21',
    settings:
      'M9 3L10 1H14L15 4L18 5L21 5L23 9L20 11V14L22 17L19 21L16 20L14 21L13 23H10L9 20L6 19L3 20L1 16L4 13V10L2 7L5 4L8 5ZM16 12A4 4 0 1 1 8 12A4 4 0 1 1 16 12',
    eye: 'M1 12Q12 -3 23 12Q12 27 1 12ZM16 12A4 4 0 1 1 8 12A4 4 0 1 1 16 12',
    close: 'M5 5L19 19M19 5L5 19',
  }
  const icon = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icons[k]}"/></svg>`
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    )
  const name = t => t == null ? '暗牌' : t >= 27 ? '东南西北白发中'[t - 27] : ((t % 9) + 1) + '万筒条'[Math.floor(t / 9)]
  const suit = t => Math.floor(t / 9)
  const mode = () => pub.options.sichuan ? '四川血战到底' : '大众麻将'
  const directionLabel = () => ['', '下家', '对家', '上家'][pub.direction]
  const types = {
    tsumo: '自摸',
    ron: '胡牌',
    chi: '吃',
    pon: '碰',
    kan: '明杠',
    ankan: '暗杠',
    kakan: '加杠',
    pass: '过',
    next: '下一局',
  }
  let view,
    pub,
    mine,
    readOnly,
    actions = new Map(),
    discards = new Set(),
    syncKey
  let selected = -1,
    swapping = [],
    focus = 0,
    dialog = '',
    group = '',
    hostSpeed = 1,
    winIndex = 0
  let timer,
    alertTimer,
    ordered = [],
    previousRound,
    pendingDraw = null,
    layoutHeightMode = 'auto'
  const reducedMotion = () => opt.reduced || matchMedia('(prefers-reduced-motion: reduce)').matches
  function clearPendingDraw() {
    if (!pendingDraw) return
    clearTimeout(pendingDraw.timer)
    pendingDraw = null
  }
  function pauseDuration() {
    const rate = Math.min(8, Math.max(0.25, opt.speed * hostSpeed))
    // 舍牌落定 250ms 后，常规 200–600ms，约 22% 偶发 800–1500ms 模拟有人犹豫吃碰杠。
    const gap = Math.random() < 0.22 ? 800 + Math.random() * 700 : 200 + Math.random() * 400
    return Math.round((250 + gap) / rate)
  }
  function finishPendingDraw(skipMotion = false) {
    if (!pendingDraw) return
    const { drawCue } = pendingDraw
    clearPendingDraw()
    if (!view) return
    render()
    if (!skipMotion && drawCue) Motion.playDraw(opt, hostSpeed)
    auto()
  }
  const post = (data) => parent.postMessage(data, '*')
  const draft = window.connectDraft((state, message) => {
    if (!view || readOnly) return
    const wasWaiting = !!pendingDraw
    if (state.busy || state.action_type) {
      clearTimeout(timer)
      clearPendingDraw()
    }
    if (state.action_type === 'discard' && state.payload?.tile != null) {
      if (ordered[selected] !== state.payload.tile) selected = ordered.indexOf(state.payload.tile)
    } else if (state.action_type === 'exchange') {
      const picked = []
      for (const label of state.payload?.group?.split(' ') || []) {
        const i = ordered.findIndex((t, j) => name(t) === label && !picked.includes(j))
        if (i >= 0) picked.push(i)
      }
      if (picked.length === 3 && exchangeName() !== state.payload.group) swapping = picked
    } else {
      selected = -1
      group = ''
      if (swapping.length === 3) swapping = []
    }
    // 草稿回执可能紧跟在点牌之后。只有提前结束摸牌停顿才需要同步桌心和牌数。
    if (wasWaiting && !pendingDraw) render()
    else refreshSelection()
    toast(message)
  })
  const playable = () => !readOnly && mine && !draft.busy
  const exchangeName = () => swapping.map(i => ordered[i]).sort((a,b) => a-b).map(name).join(' ')
  function pickLayout(width, height) {
    const ratio = width / Math.max(height, 1)
    if (ratio < 0.82) return { mode: 'portrait', dw: 760, dh: 1260 }
    if (ratio < 1.32) return { mode: 'tablet', dw: 1320, dh: 1120 }
    if (height < 460 && width < 1100) return { mode: 'compact', dw: 1680, dh: 1000 }
    return { mode: 'desktop', dw: 1920, dh: 1080 }
  }
  function resize() {
    const width = innerWidth
    const naturalHeight =
      width < 540 ? Math.max(1, Math.round(width * 1.48)) : Math.max(1, Math.round((width * 9) / 16))
    if (layoutHeightMode === 'auto' && width > 0) {
      post({ type: 'resize', height: naturalHeight })
    }
    const height =
      layoutHeightMode === 'allocated'
        ? innerHeight
        : innerHeight > 0
          ? innerHeight
          : naturalHeight
    if (width > 0 && height > 0) {
      const { mode, dw, dh } = pickLayout(width, height)
      document.body.dataset.layout = mode
      stage.dataset.layout = mode
      stage.style.setProperty('--dw', `${dw}px`)
      stage.style.setProperty('--dh', `${dh}px`)
      stage.style.setProperty('--scale', Math.min(width / dw, height / dh))
    }
    stage.classList.toggle('small', width < 950)
  }
  function toast(text) {
    clearTimeout(alertTimer)
    $('#notice').textContent = text
    if (text) alertTimer = setTimeout(() => ($('#notice').textContent = ''), 3000)
  }
  function tile(t, cls = '', attrs = '', title = name(t)) {
    const back = t == null,
      tag = attrs.includes('data-hand=') ? 'button' : 'span'
    return `<${tag} class="tile ${back ? 'back' : ''} ${cls}" ${attrs} title="${esc(title)}" aria-label="${esc(title)}"
      ${back ? '' : `data-tile="${t}" data-base="${t}"`}><i><img alt="" draggable="false" src="${back ? 'crest.svg' : `tiles/${t}.webp`}"></i></${tag}>`
  }
  const tiles = (list) => list.map((t) => tile(t)).join('')
  function direction(i) {
    const d = (i - focus + pub.seats) % pub.seats
    return d
  }
  function meld(m, seat) {
    const faces = m.tiles.slice()
    if (m.kind === '暗杠') {
      faces.sort((a, b) => b - a)
      return tile(null) + tile(faces[0]) + tile(faces[1]) + tile(null)
    }
    const borrowed = m.taken ?? faces[0]
    const added = m.kind === '加杠' ? faces.pop() : null
    faces.splice(faces.indexOf(borrowed), 1)
    const from = (m.from - seat + pub.seats) % pub.seats
    const side = from === 1 ? faces.length : from === 2 && pub.seats === 4 ? 1 : 0
    const parts = faces.map((t) => tile(t))
    parts.splice(
      side,
      0,
      `<span class="borrowed">${tile(borrowed, 'side')}${added == null ? '' : tile(added, 'side stacked')}</span>`,
    )
    return parts.join('')
  }
  function sets(row, i) {
    return row.sets
      .map((m) => `<div class="meld" title="${m.kind} · ${pub.players[m.from].wind}家">${meld(m, i)}</div>`)
      .join('')
  }
  // Android WebView 重建透视图层时可能短暂露出桌布。分区保留节点，跳过内容相同的写入。
  const markup = new WeakMap()
  function fill(node, html) {
    if (markup.get(node) === html) return
    node.innerHTML = html
    markup.set(node, html)
  }
  function river(node, row, i, d) {
    const rows = Math.ceil(row.river.length / 6)
    // 触屏的正交投影没有远端透视缩小，长牌河要给对家叠放的加杠留出空间。
    const limit = d % 2 ? 388 : d === 2 && matchMedia('(pointer: coarse)').matches ? 196 : 242
    const scale = Math.min(1, limit / (Math.max(rows, 1) * 69))
    let html = ''
    for (let start = 0; start < row.river.length; start += 6) {
      const line = row.river.slice(start, start + 6)
      html +=
        `<div class="line">` +
        line
          .map((t, j) => {
            const k = start + j,
              taken = row.called.includes(k + 1)
            const latest = i === pub.turn && pub.offered === t && k === row.river.length - 1 && !taken
            // 右家和对家的牌河从近往远排，让近处的牌挡住后排的侧壁。
            const layer = d === 1 ? 6 - j : d === 2 ? rows - start / 6 : 0
            return tile(
              t,
              [taken ? 'called' : '', latest ? 'latest' : ''].join(' '),
              `data-instance-id="river-${i}-${k}" style="z-index:${layer}"`,
              `${row.wind}家 第${k + 1}打 · ${name(t)}${taken ? ' 已被取走' : ''}`,
            )
          })
          .join('') +
        '</div>'
    }
    node.style.setProperty('--fit', scale)
    fill(node, html)
  }
  function counter(row, i, d, active) {
    return `<div class="score s${d} ${active ? 'lit' : ''}"><b class="${row.wind === '东' ? 'east' : ''}">${row.wind}</b><strong>${row.points}</strong></div>`
  }
  function seatTag(node, row, i, active) {
    const nick = esc(view.players[i].display_name)
    node.classList.toggle('active', active)
    fill(node, `<div class="seal">${row.wind}</div><div class="nickname" title="${nick}">${nick}</div>
      <div class="tags">${row.missing != null ? '<b>缺' + '万筒条'[row.missing] + '</b>' : ''}${row.won ? '<b class="won-tag">已胡</b>' : ''}</div>`)
  }
  function discardHint(t) {
    const tip = mine?.after_discard?.[t]
    return tip ? '听 ' + tip.map(name).join(' ') : ''
  }
  function rack(node, row, i) {
    const self = mine?.seat === i
    const hideDraw = Boolean(pendingDraw && i === pub.turn)
    fill(node, `<div class="concealed"></div>${sets(row, i)}`)
    const hand = node.firstElementChild
    if (self) {
      const visible = hideDraw && mine.draw != null ? ordered.slice(0, -1) : ordered
      fill(hand, visible
        .map((t, j) => {
          const draw = !hideDraw && j === visible.length - 1 && mine.draw != null
          const tip = discardHint(t)
          return tile(
            t,
            [draw ? 'drawn' : '', !hideDraw && tip ? 'candidate' : ''].join(' '),
            `data-hand="${j}"`,
            (draw ? '摸入 · ' : '') + name(t) + (tip ? ' · 打后' + tip : ''),
          )
        })
        .join(''))
    } else if (row.shown) {
      fill(hand, tiles(row.shown))
    } else {
      // 摸打只增减末尾的暗牌。复盘从摊牌退回时先清空所有明牌。
      const count = hideDraw ? Math.max(0, row.count - 1) : row.count
      if (markup.delete(hand)) hand.replaceChildren()
      while (hand.childElementCount > count) hand.lastElementChild.remove()
      if (hand.childElementCount < count) hand.insertAdjacentHTML('beforeend', tile(null).repeat(count - hand.childElementCount))
    }
  }
  function refreshSelection() {
    const hideDraw = pendingDraw && mine?.seat === pub.turn
    const exchange = actions.has('exchange')
    table.querySelectorAll('[data-hand]').forEach((btn) => {
      const j = Number(btn.dataset.hand)
      const t = ordered[j]
      const ok = !hideDraw && (exchange
        ? swapping.includes(j) || (swapping.length < 3 && ordered.filter(x => suit(x) === suit(t)).length >= 3 && (!swapping.length || suit(ordered[swapping[0]]) === suit(t)))
        : discards.has(t))
      btn.classList.toggle('selected', !hideDraw && (selected === j || swapping.includes(j)))
      btn.classList.toggle('muted', !!(!hideDraw && (exchange || discards.size) && !ok))
      if (ok && playable()) btn.removeAttribute('aria-disabled')
      else if (!btn.hasAttribute('aria-disabled')) btn.setAttribute('aria-disabled', 'true')
    })
    operationBar()
  }
  const toggle = (k) => `<button data-toggle="${k}" aria-pressed="${opt[k]}">${labels[k]}<i></i></button>`
  function controls() {
    return `<div class="tool-dock" role="toolbar" aria-label="牌桌工具">
      ${!mine ? `<button data-command="rotate">${icon('eye')}<span>观战 · ${pub.players[focus].wind}家</span></button>` : ''}
      <button data-command="rules" title="游戏规则" aria-label="游戏规则" aria-haspopup="dialog">${icon('book')}</button>
      <button data-command="settings" title="牌桌设置" aria-label="牌桌设置">${icon('settings')}</button></div>
      ${mine && !readOnly ? `<aside class="switches" aria-label="牌桌快捷开关">${['sort', 'win', 'skip', 'draw'].map(toggle).join('')}</aside>` : ''}`
  }
  function operationBar() {
    const bar = $('#operations')
    if (!bar) return
    let msg = '',
      html = ''
    const possible = [...actions.keys()].filter(k => !['discard','exchange'].includes(k))
    if (pub.result) html = '<button data-command="result">查看结算</button>'
    else if (draft.busy) msg = '行动处理中…'
    else if (view.phase === 'exchange') {
      msg = actions.has('exchange')
        ? swapping.length === 3 ? '换出 ' + exchangeName() + ' · 请在浮条确认' : '点选三张同花色牌　' + swapping.length + ' / 3'
        : '等待' + pub.players[pub.turn].wind + '家换牌'
    } else if (view.phase === 'missing') {
      msg = (mine ? '换给' + directionLabel() + ' · 换入 ' + mine.received.map(name).join(' ') + '　' : '') +
        (possible.length ? '请选择定缺' : mine?.missing != null ? '已选缺' + '万筒条'[mine.missing] : '等待定缺')
      html = possible.map(k => `<button data-act="${k}">${esc(actions.get(k).label)}</button>`).join('')
    } else if (pendingDraw) {
      msg = mine?.wait.length ? '听 ' + mine.wait.map(name).join(' ') : ''
    } else if (group) {
      html =
        possible
          .filter((k) => k.startsWith(group + '_'))
          .map(
            (k) =>
              `<button data-act="${k}" aria-label="${esc(actions.get(k).label)}">${types[group]} ${tiles(k.split('_').slice(1).map(Number))}</button>`,
          )
          .join('') + '<button data-command="cancel">返回</button>'
    } else {
      const groups = [...new Set(possible.map((k) => k.split('_')[0]))]
      for (const g of groups) {
        const items = possible.filter((k) => k.split('_')[0] === g)
        const multi = items.length > 1
        const label = types[g] || actions.get(items[0]).label
        const add = !multi && ['ankan', 'kakan'].includes(g) ? tile(Number(items[0].split('_')[1])) : ''
        html += `<button class="act ${g}" ${multi ? `data-group="${g}"` : `data-act="${items[0]}"`}>${esc(label)}${add}</button>`
      }
      if (mine?.wait.length) msg = '听 ' + mine.wait.map(name).join(' ')
      if (mine && pub.players[mine.seat].won) msg = '已胡牌 · 观战中'
      if (discards.size && mine.missing != null && ordered.some(t => suit(t) === mine.missing)) msg = '请先打完' + '万筒条'[mine.missing] + '牌'
      if (view.phase === 'claim' && actions.size) msg = pub.note
      if (selected >= 0) msg = discardHint(ordered[selected]) || msg
    }
    if (readOnly && mine) msg = '只读 · 席位复盘'
    bar.classList.toggle('combinations', !!group)
    fill(bar, `<div class="hint">${esc(msg)}</div><div class="buttons">${html}</div>`)
  }
  function rankCards() {
    const ranks = pub.players.map((p, i) => ({ ...p, i })).sort((a, b) => b.points - a.points || a.i - b.i)
    const winners = new Set(pub.wins.map((w) => w.seat))
    return ranks
      .map(
        (p, j) => `<div class="rank ${winners.has(p.i) ? 'winner' : ''}">
        <b>${1 + ranks.findIndex(x => x.points === p.points)}</b>
        <span class="rank-name"><i class="rank-wind">${p.wind}</i>${esc(view.players[p.i].display_name)}</span>
        <strong>${p.points}</strong>
        <em class="${p.delta < 0 ? 'loss' : p.delta > 0 ? 'gain' : ''}">${p.delta > 0 ? '+' : ''}${p.delta}</em>
      </div>`,
      )
      .join('')
  }

  function winBanner() {
    const idx = Math.min(winIndex, pub.wins.length - 1)
    const w = pub.wins[idx]
    const row = pub.players[w.seat]
    const h = (row.shown || []).slice()
    if (w.tsumo) h.pop()
    const compact = h.length + row.sets.reduce((n, m) => n + m.tiles.length, 0) >= 15
    const list = w.items.map(([name, fan]) => ({name, badge: `<b>${fan}</b><span>番</span>`}))
    const split = Math.ceil(list.length / 2)
    const leftList = list.slice(0, split)
    const rightList = list.slice(split)
    const renderYaku = (items, offset) =>
      items
        .map(
          (item, k) => `<div class="yaku-row" style="--idx:${offset + k}">
            <span class="yaku-name">${esc(item.name)}</span>
            <span class="han-pill">${item.badge}</span>
          </div>`,
        )
        .join('')
    const rawFan = w.items.reduce((n, x) => n + x[1], 0)
    const capped = rawFan > w.fan
    const entry = pub.ledger?.find(e => e.seat === w.seat && ['自摸','点炮胡','抢杠胡'].includes(e.kind))
    const payers = entry ? entry.payers.map(i => pub.players[i].wind).join('、') :
      w.tsumo ? String(w.points / w.unit) : pub.players[w.source].wind
    const splitText = (capped ? rawFan + '番封至' + w.fan + '番 · ' : '') +
      payers + '家' + (w.points > w.unit ? '各' : '') + '付 2^' + w.fan + ' = ' + w.unit + ' 分'
    const tabs =
      pub.wins.length > 1
        ? `<div class="win-tabs" role="tablist">${pub.wins
            .map((item, k) => {
              const p = pub.players[item.seat]
              return `<button role="tab" aria-selected="${k === idx}" data-win="${k}">${k + 1}/${pub.wins.length} ${p.wind}家 · ${esc(view.players[item.seat].display_name)}</button>`
            })
            .join('')}</div>`
        : ''
    const title = view.phase === 'finished' ? '终局胡牌结算' : '本局胡牌结算'
    return `<div class="veil win-veil"><section class="win-banner" role="dialog" aria-label="${title}">
      <div class="win-slab" aria-hidden="true">
        <svg class="win-watermark" viewBox="0 0 320 320"><g>
          <circle cx="160" cy="160" r="128"/><circle cx="160" cy="160" r="96"/>
          <path d="M160 32 Q196 104 160 160 Q124 104 160 32 Z"/>
          <path d="M288 160 Q216 196 160 160 Q216 124 288 160 Z"/>
          <path d="M160 288 Q124 216 160 160 Q196 216 160 288 Z"/>
          <path d="M32 160 Q104 124 160 160 Q104 196 32 160 Z"/>
          <path d="M70 70 Q138 102 160 160 Q102 138 70 70 Z"/>
          <path d="M250 70 Q218 138 160 160 Q182 102 250 70 Z"/>
          <path d="M250 250 Q182 218 160 160 Q218 182 250 250 Z"/>
          <path d="M70 250 Q102 182 160 160 Q138 218 70 250 Z"/>
        </g></svg>
      </div>
      <div class="win-inner">
        <header class="win-head">
          <div class="win-who">
            <span class="win-wind">${row.wind}</span>
            <strong class="win-nick">${esc(view.players[w.seat].display_name)}</strong>
            <span class="win-way">${w.tsumo ? '自摸' : w.items.some(x => x[0] === '抢杠胡') ? '抢杠胡' : '接炮胡'}</span>
            ${view.phase === 'finished' ? '<span class="win-final-tag">终局</span>' : ''}
          </div>
          ${tabs}
          <button class="win-close" aria-label="关闭" data-command="cancel">${icon('close')}</button>
        </header>
        <div class="win-hand-row ${compact ? 'compact' : ''}">
          <div class="won">${tiles(h)}<span class="win-tile-wrap">${tile(w.tile, 'drawn')}<em class="win-stamp">胡</em></span>${sets(row, w.seat)}</div>
        </div>
        <button class="account" data-command="ledger">本局流水 · 查看胡牌与杠分明细 ›</button>
        <div class="win-score-grid ${list.length > 8 ? 'dense' : ''}">
          <div class="yaku-col left">${renderYaku(leftList, 0)}</div>
          <div class="win-seal-col">
            <div class="han-seal"><div class="seal-han"><b>${w.fan}</b><span>番</span></div></div>
          </div>
          <div class="yaku-col right">${renderYaku(rightList, leftList.length)}</div>
        </div>
        <div class="win-payout-bar">
          <strong class="win-level">${capped ? "封顶 · " : ""}胡牌得分</strong>
          <div class="win-points-wrap">
            <strong class="win-points">+${w.points}<span>分</span></strong>
            ${splitText ? `<small class="win-split">${esc(splitText)}</small>` : ''}
          </div>
        </div>
        <footer class="win-bottom-bar">
          <div class="win-ranks">${rankCards()}</div>
          ${actions.has('next') ? '<button class="next" data-act="next">下一局</button>' : ''}
        </footer>
      </div>
    </section></div>`
  }
  function ledger() {
    const entries = pub.ledger.map(e => `<div class="payment">
      <strong>${pub.players[e.seat].wind}家 · ${e.kind} ${name(e.tile)}</strong>
      <span>${e.payers.map(i => pub.players[i].wind).join('、')}家${e.payers.length > 1 ? '各' : ''}付 ${e.unit}</span>
      <b>+${e.unit * e.payers.length}</b></div>`).join('')
    const balances = pub.players.map((p,i) => {
      const pay = pub.ledger.reduce((n,e) => n + (e.payers.includes(i) ? e.unit : 0), 0)
      return `<div class="balance-row"><b>${esc(p.wind)}家</b><span>收入 ${pay + p.delta} · 支出 ${pay}</span><b>${p.points - p.delta} → ${p.points}</b></div>`
    }).join('')
    return (entries || '<p>本局暂无收付</p>') + '<h3>各家收支与前后积分</h3>' + balances + rankCards()
  }
  function rulesBody() {
    const { sichuan, length, cap, multi_ron } = pub.options
    const play = sichuan
      ? `<p>只用万、筒、条共 108 张，不能吃牌。换三张时各选三张同花色的牌，${directionLabel() ? '本局统一换给' + directionLabel() : '所有人选好后随机决定统一的换牌方向'}。</p>
        <p>换牌后选一门定缺。手里还有缺门牌时，必须先打完，不能碰、杠、胡。胡牌后退场，不再收付。三家胡牌或牌墙摸尽时结束，流局保留胡分和杠分。</p>`
      : `<p>共 136 张，含万、筒、条和风牌、箭牌。只能吃上家的牌，可以碰或杠任意一家的牌。胡牌优先，其次是碰或明杠，最后是吃。有人胡牌即结算。</p>`
    return `<h3>${mode()} · ${length} 局 · ${cap} 番封顶</h3>
      ${play}
      <p>${multi_ron ? '允许一炮多响，点炮者向每位胡家付分。' : '一炮只能一响，从下家起按顺序只结算第一位选择胡牌的玩家。'}自摸时，其余在场玩家各付一份。</p>
      <h3>胡牌与番数</h3>
      <p>凑齐四组顺子、刻子或杠，加一对将即可胡牌。也可胡门清七对，四张相同的牌可作两对。${sichuan ? '' : '大众麻将还可胡十三幺。'}</p>
      <p>平胡 1 分，每加一番翻倍。碰碰胡、杠上开花、抢杠胡各 1 番，清一色、七对各 2 番。${sichuan ? '' : '混一色 1 番，字一色 4 番，十三幺 5 番。'}番数可叠加，每份最高 ${2 ** cap} 分，杠分另算。</p>
      <h3>开杠与结算</h3>
      <p>明杠由出牌者付 2 分。暗杠由其余在场玩家各付 2 分，加杠各付 1 分。仅加杠可抢，抢杠成功不算杠分。每局轮庄，累计分最高者获胜，同分并列。</p>`
  }
  function showDialog() {
    if (!dialog) {
      overlay.replaceChildren()
      return
    }
    const settings = dialog === 'settings',
      result = dialog === 'result'
    if (result && pub.wins.length) {
      overlay.innerHTML = winBanner()
      return
    }
    const title = dialog === 'ledger' ? '本局流水' : settings
      ? '牌桌设置'
      : result
        ? view.phase === 'finished'
          ? '最终顺位'
          : '本局结算'
        : '游戏规则'
    const content = dialog === 'ledger' ? ledger() : settings
      ? `${mine && !readOnly ? `<h3>打牌辅助</h3><div class="options">${['sort', 'win', 'skip', 'draw'].map(toggle).join('')}</div>` : ''}
      <h3>画面与音效</h3>
      <div class="options">${['sound', 'pause', 'reduced'].map(toggle).join('')}</div>
      <button data-command="speed">演出速度 × ${opt.speed}</button>
      <p>单击选牌，点其他牌可改选。右键选择过牌。所有行动（含预选）均在底部浮条确认或取消。关闭理牌时保留新牌的摸入顺序；开启拟真停顿时，无人吃碰杠的切换会加入短暂随机缓冲（点击可随时跳过）。</p>`
      : result
        ? '<p>' + esc(pub.result) + '</p>' + ledger()
        : rulesBody()
    // 换牌方向公布后刷新规则，同时保留阅读位置。
    const scrollTop = dialog === 'rules' && overlay.querySelector('.scroll')?.scrollTop
    overlay.innerHTML = `<div class="veil"><section class="dialog" role="dialog" aria-label="${title}">
      <header>${title}<button aria-label="关闭" data-command="cancel">${icon('close')}</button></header>
      <div class="scroll">${content}</div>
      ${result && actions.has('next') ? '<button class="next" data-act="next">下一局</button>' : ''}</section></div>`
    if (scrollTop) overlay.querySelector('.scroll').scrollTop = scrollTop
  }
  function mountTable() {
    const rivers = pub.players.map((_, i) => `<div class="river r${direction(i)}"></div>`)
    const seats = pub.players.map((_, i) => {
      const d = direction(i)
      return `<section class="seat p${d}" data-seat="${i}"></section><div class="rack rack${d}" data-rack="${i}"></div>`
    })
    table.innerHTML = `<div class="plane"><div class="inlay"></div><div id="counter"></div>${rivers.join('')}</div>
      ${seats.join('')}<div id="controls"></div><div id="operations"></div>`
  }
  function render() {
    let scores = ''
    // 吃碰杠或胡牌尚未确认、或正在等待拟真停顿时，灯仍停在出牌人，确认/摸牌后再切到下家。
    const lampId = pendingDraw
      ? view.players[pendingDraw.discardSeat]?.actor_id
      : view.phase === 'claim'
        ? view.players[pub.turn]?.actor_id
        : view.active_speaker_id
    const remaining = pendingDraw ? pub.remaining + 1 : pub.remaining
    pub.players.forEach((row, i) => {
      const d = direction(i),
        active = view.players[i].actor_id === lampId
      scores += counter(row, i, d, active)
      river($(`.river.r${d}`), row, i, d)
      seatTag($(`.seat.p${d}`), row, i, active)
      rack($(`.rack${d}`), row, i)
    })
    document.body.classList.toggle('still', opt.reduced)
    table.inert = !!dialog
    fill($('#counter'), `${scores}
      <div id="center"><strong>${view.phase === 'exchange' ? '换三张' : view.phase === 'missing' ? '定缺' : '第 ' + pub.hand_no + ' 局'}</strong><span>余 <b>${remaining}</b></span></div>`)
    fill($('#controls'), controls())
    refreshSelection()
    showDialog()
  }
  // 保留同局手牌相对次序，仅使用授权手牌做多重集对齐。切换席位或跳转时重建。
  function updateOrder(reset) {
    const list = mine?.hand.slice() || []
    if (!mine || opt.sort || reset) {
      ordered = list
      return
    }
    if (mine.draw != null) list.pop()
    ordered = ordered.filter((t) => {
      const i = list.indexOf(t)
      if (i < 0) return false
      list.splice(i, 1)
      return true
    })
    ordered.push(...list)
    if (mine.draw != null) ordered.push(mine.draw)
  }
  function submit(type, payload = null) {
    if (!playable() || !actions.has(type) || !Number.isSafeInteger(view.phase_seq)) return
    if (type === 'discard' && !discards.has(payload?.tile)) return
    clearTimeout(timer)
    Motion.stop()
    draft.update(type, payload)
  }
  function auto() {
    clearTimeout(timer)
    if (pendingDraw || draft.state.action_type || !playable() || !actions.size || dialog || group || swapping.length || selected >= 0) return
    const win = actions.has('tsumo') ? 'tsumo' : actions.has('ron') ? 'ron' : null
    if (win && !opt.win) return
    const type =
      win ||
      (opt.skip && actions.has('pass')
        ? 'pass'
        : opt.draw && mine.draw != null && discards.has(mine.draw)
          ? 'discard'
          : null)
    if (type) timer = setTimeout(() => submit(type, type === 'discard' ? { tile: mine.draw } : null), 440)
  }
  function sync(data) {
    const next = data.view
    if (!next?.public_state?.players || !Array.isArray(next.allowed_actions)) return
    const key = JSON.stringify([
      next.room_id,
      next.viewer_id,
      next.phase_seq,
      next.phase,
      next.round_num,
      next.active_speaker_id,
      data.read_only,
      next.public_state,
      next.private_state,
      next.allowed_actions,
    ])
    hostSpeed = data.speed || 1
    if (key === syncKey) {
      if (!data.presentation) {
        Motion.stop()
        Motion.reset()
      }
      return
    }
    const changedSeat = !view || next.viewer_id !== view.viewer_id || next.room_id !== view.room_id ||
      next.private_state?.seat !== view.private_state?.seat || next.public_state.seats !== pub.seats
    const reset = changedSeat || next.round_num !== previousRound || next.phase_seq !== view.phase_seq + 1
    const prev = Motion.capture()
    Motion.stop()
    clearPendingDraw()
    clearTimeout(timer)
    toast('')
    if (changedSeat) {
      focus = 0
      Object.assign(opt, { win: false, skip: false, draw: false })
    }
    syncKey = key
    view = next
    previousRound = view.round_num
    pub = view.public_state
    mine = Array.isArray(view.private_state?.hand) ? view.private_state : null
    focus = mine?.seat ?? focus % pub.seats
    if (changedSeat) mountTable()
    readOnly = data.read_only !== false || !mine
    actions = new Map((readOnly ? [] : view.allowed_actions).map((a) => [a.action_type, a]))
    const choices = actions.get('discard')?.payload_schema?.properties?.tile?.oneOf
    discards = new Set(choices?.map((choice) => choice.const))
    selected = -1
    group = ''
    swapping = []
    winIndex = 0
    if (changedSeat || dialog === 'result' || dialog === 'ledger') dialog = ''
    if (pub.result) dialog = 'result'
    updateOrder(reset)
    const cues = data.presentation?.cues || []
    const moveCue = cues.find((c) => c.kind === 'move' && c.to?.id?.startsWith('river-'))
    const drawCue = cues.find((c) => c.kind === 'draw')
    const shouldPause = Boolean(
      opt.pause && !reducedMotion() && !reset && !pub.result && moveCue && drawCue && !draft.state.action_type,
    )
    if (shouldPause) {
      const discardSeat = Number(moveCue.to.id.split('-')[1])
      pendingDraw = {
        discardSeat,
        drawCue,
        timer: setTimeout(() => finishPendingDraw(false), pauseDuration()),
      }
      render()
      Motion.play({ ...data.presentation, cues: cues.filter((c) => c !== drawCue) }, prev, opt, hostSpeed)
      return
    }
    render()
    if (data.presentation) Motion.play(data.presentation, prev, opt, hostSpeed)
    else Motion.reset()
    auto()
  }
  function cancel() {
    if (dialog) dialog = ''
    else if (!draft.busy) {
      draft.cancel()
      group = ''
      swapping = []
      selected = -1
    }
    render()
    auto()
  }
  function pick(btn) {
    const j = Number(btn.dataset.hand),
      t = ordered[j]
    if (!playable() || btn.getAttribute('aria-disabled') === 'true') return
    if (actions.has('exchange')) {
      if (swapping.includes(j)) {
        if (swapping.length === 3) draft.cancel()
        swapping = swapping.filter(x => x !== j)
      } else swapping.push(j)
      if (swapping.length === 3) submit('exchange', {group: exchangeName()})
      refreshSelection()
      return
    }
    selected = j
    refreshSelection()
    submit('discard', { tile: t })
  }
  stage.addEventListener('pointerdown', () => {
    Motion.stop()
    if (pendingDraw) finishPendingDraw(true)
    if (opt.sound) Motion.unlock()
  })
  stage.addEventListener('click', (e) => {
    const btn = e.target.closest('button')
    if (!btn || !view) return
    const a = btn.dataset
    if (a.hand != null) {
      pick(btn)
      return
    }
    if (a.act) {
      submit(a.act)
      return
    }
    if (a.win != null) {
      winIndex = Number(a.win)
      showDialog()
      return
    }
    if (a.toggle) {
      opt[a.toggle] = !opt[a.toggle]
      if (a.toggle === 'sort') {
        const chosen = ordered[selected]
        updateOrder(false)
        if (ordered[selected] !== chosen) selected = ordered.indexOf(chosen)
      }
      if (a.toggle === 'sound' && opt.sound) Motion.unlock()
      if ((a.toggle === 'pause' && !opt.pause) || (a.toggle === 'reduced' && opt.reduced)) finishPendingDraw(true)
    }
    if (a.group) group = a.group
    if (a.command === 'cancel') {
      cancel()
      return
    }
    if (['rules', 'settings', 'result', 'ledger'].includes(a.command)) dialog = a.command
    if (a.command === 'rotate' && !mine) {
      focus = (focus + 1) % pub.seats
      mountTable()
    }
    if (a.command === 'speed') opt.speed = opt.speed === 1 ? 1.5 : opt.speed === 1.5 ? 2 : 1
    render()
    auto()
  })
  stage.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    if (dialog || swapping.length) {
      cancel()
      return
    }
    submit('pass')
  })
  document.addEventListener('keydown', (e) => {
    Motion.stop()
    if (pendingDraw) finishPendingDraw(true)
    if (view && e.key === 'Escape') cancel()
  })
  table.addEventListener('pointerover', (e) => {
    const t = e.target.closest('[data-base]')
    if (t) table.querySelectorAll(`[data-base="${t.dataset.base}"]`).forEach((x) => x.classList.add('match'))
  })
  table.addEventListener('pointerout', () =>
    table.querySelectorAll('.match').forEach((x) => x.classList.remove('match')),
  )
  window.addEventListener('resize', resize)
  window.addEventListener('message', (e) => {
    if (e.source !== parent || !e.data) return
    const msg = e.data
    if (msg.type === 'layout_mode') {
      const nextMode = msg.height === 'allocated' ? 'allocated' : 'auto'
      if (layoutHeightMode !== nextMode) {
        layoutHeightMode = nextMode
        document.documentElement.classList.toggle('allocated', nextMode === 'allocated')
        resize()
      }
      return
    }
    if (msg.type === 'view_sync') sync(msg)
  })
  post({ type: 'ready' })
  resize()
})()


