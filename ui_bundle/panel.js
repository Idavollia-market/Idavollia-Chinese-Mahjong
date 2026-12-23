// 中国麻将 · 独立沙盒面板渲染脚本（按 data-panel 分别渲染 ledger / standings / rules）。
// 仅只读消费当前视角投影，不持有宿主动作草稿。
;(() => {
  'use strict'
  const panelKind = document.documentElement.dataset.panel || 'ledger'
  const root = document.getElementById('panel-root')
  const post = (data) => parent.postMessage(data, '*')
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    )
  const tileName = (t) =>
    t == null ? '暗牌' : t >= 27 ? '东南西北白发中'[t - 27] : ((t % 9) + 1) + '万筒条'[Math.floor(t / 9)]
  const dirLabel = (d) => ['', '下家', '对家', '上家'][d] || ''

  let view = null
  let layoutMode = 'auto'
  let lastReportedHeight = 0

  function reportHeight(force = false) {
    if (layoutMode !== 'auto') return
    const h = Math.ceil(Math.max(root.getBoundingClientRect().height, root.scrollHeight)) + 6
    if (h > 0 && (force || Math.abs(h - lastReportedHeight) >= 2)) {
      lastReportedHeight = h
      post({ type: 'resize', height: h })
    }
  }

  function tileHtml(t) {
    const label = tileName(t)
    return `<span class="tile" title="${esc(label)}" aria-label="${esc(label)}"><i><img alt="" draggable="false" src="tiles/${t}.webp"></i></span>`
  }

  function renderLedger(pub, mine) {
    const sichuan = Boolean(pub.options?.sichuan)
    const modeName = sichuan ? '四川血战到底' : '大众麻将'
    const privateHints = []
    if (mine) {
      if (mine.missing != null) privateHints.push(`<span>本席定缺：<strong>缺${'万筒条'[mine.missing]}</strong></span>`)
      if (mine.wait?.length) {
        privateHints.push(
          `<strong>听牌</strong><div class="wait-tiles">${mine.wait.map(tileHtml).join('')}</div>`,
        )
      }
    }
    const privateBox = privateHints.length ? `<div class="private-box">${privateHints.join('')}</div>` : ''
    const noteText = pub.result || pub.note

    const ledgerEntries = (pub.ledger || [])
      .slice()
      .reverse()
      .map((e) => {
        const payers = e.payers.map((idx) => pub.players[idx]?.wind || '').join('、')
        const total = e.unit * e.payers.length
        return `<div class="ledger-row">
          ${e.tile != null ? tileHtml(e.tile) : ''}
          <div class="ledger-main">
            <strong>${esc(pub.players[e.seat]?.wind || '')}家 · ${esc(e.kind)} ${esc(tileName(e.tile))}</strong>
            <span>${esc(payers)}家${e.payers.length > 1 ? '各' : ''}付 ${e.unit} 分</span>
          </div>
          <span class="ledger-gain">+${total}</span>
        </div>`
      })
      .join('')

    return `<section class="card" aria-label="局况与本局流水">
      <div class="card-head">
        <h2>局况与流水</h2>
        <span>共 ${(pub.ledger || []).length} 笔</span>
      </div>
      <div class="meta-row">
        <span class="mode-badge">${modeName}</span>
        <span class="pill">第 <strong>${pub.hand_no}/${pub.options.length}</strong> 局</span>
        <span class="pill">余 <strong>${pub.remaining}</strong> 张</span>
        ${sichuan && pub.direction ? `<span class="pill">换给 <strong>${dirLabel(pub.direction)}</strong></span>` : ''}
      </div>
      ${noteText ? `<div class="note">${esc(noteText)}</div>` : ''}
      ${privateBox}
      <div class="ledger-list">
        ${ledgerEntries || '<div class="ledger-empty">本局暂无胡牌或杠分收付</div>'}
      </div>
    </section>`
  }

  function renderStandings(pub, mine) {
    const ranks = pub.players
      .map((p, i) => ({ ...p, i }))
      .sort((a, b) => b.points - a.points || a.i - b.i)
    const lampId = view.phase === 'claim' ? view.players[pub.turn]?.actor_id : view.active_speaker_id
    return `<section class="card" aria-label="实时顺位">
      <div class="card-head">
        <h2>实时顺位</h2>
        <span>余牌 ${pub.remaining} 张</span>
      </div>
      <div class="ranks">
        ${ranks
          .map((p) => {
            const seat = view.players[p.i]
            const place = 1 + ranks.findIndex((x) => x.points === p.points)
            const isActive = seat?.actor_id === lampId
            const isMe = mine?.seat === p.i
            const deltaCls = p.delta > 0 ? 'gain' : p.delta < 0 ? 'loss' : ''
            const deltaText = p.delta > 0 ? `+${p.delta}` : p.delta < 0 ? `${p.delta}` : '±0'
            return `<div class="rank-item ${isActive ? 'active' : ''} ${isMe ? 'me' : ''}">
              <span class="rank-no">${place}</span>
              <span class="wind-chip ${p.wind === '东' ? 'east' : ''}">${p.wind}</span>
              <div class="player-meta">
                <div class="player-name">${esc(seat?.display_name || '')}</div>
                <div class="mini-tags">
                  ${isMe ? '<span class="mini-tag sub">本席</span>' : ''}
                  ${p.missing != null ? `<span class="mini-tag">缺${'万筒条'[p.missing]}</span>` : ''}
                  ${p.won ? '<span class="mini-tag won">已胡</span>' : ''}
                  <span class="mini-tag sub">手牌 ${p.count}</span>
                </div>
              </div>
              <div class="score-col">
                <strong>${p.points}</strong>
                <em class="${deltaCls}">${deltaText}</em>
              </div>
            </div>`
          })
          .join('')}
      </div>
    </section>`
  }

  function renderRules(pub) {
    const sichuan = Boolean(pub.options?.sichuan)
    const fanItems = sichuan
      ? [
          ['平胡', '0 番 / 1 分'],
          ['碰碰胡', '+1 番'],
          ['杠上开花', '+1 番'],
          ['抢杠胡', '+1 番'],
          ['清一色', '+2 番'],
          ['七对', '+2 番'],
        ]
      : [
          ['平胡', '0 番 / 1 分'],
          ['碰碰胡', '+1 番'],
          ['混一色', '+1 番'],
          ['杠上开花', '+1 番'],
          ['抢杠胡', '+1 番'],
          ['清一色', '+2 番'],
          ['七对', '+2 番'],
          ['字一色', '+4 番'],
          ['十三幺', '+5 番'],
        ]

    return `<section class="card" aria-label="房间规则与番型">
      <div class="card-head">
        <h2>规则与番型</h2>
        <span>${pub.options.cap} 番封顶 · ${pub.options.multi_ron ? '一炮多响' : '单响'}</span>
      </div>
      <div class="fan-grid">
        ${fanItems.map(([k, v]) => `<div class="fan-chip"><span>${k}</span><b>${v}</b></div>`).join('')}
      </div>
      <p class="tips">${
        sichuan
          ? `108 张万筒条，不可吃。三张同花色换给${dirLabel(pub.direction) || '随机一家'}，定缺后须先打完缺门牌。胡后退场，三家胡或摸尽结束，流局保留杠分不查罚。`
          : '136 张含风箭，可吃上家，胡优先于碰杠与吃，有人胡即结算。'
      } 暗杠每家 2 分、加杠每家 1 分、明杠点杠者 2 分，仅加杠可抢。</p>
    </section>`
  }

  function render() {
    if (!view?.public_state?.players) return
    const pub = view.public_state
    const mine = Array.isArray(view.private_state?.hand) ? view.private_state : null
    if (panelKind === 'standings') root.innerHTML = renderStandings(pub, mine)
    else if (panelKind === 'rules') root.innerHTML = renderRules(pub)
    else root.innerHTML = renderLedger(pub, mine)
    requestAnimationFrame(() => reportHeight(false))
  }

  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => reportHeight(false)).observe(root)
  }
  window.addEventListener('resize', () => requestAnimationFrame(() => reportHeight(true)))

  window.addEventListener('message', (e) => {
    if (e.source !== parent || !e.data) return
    const msg = e.data
    if (msg.type === 'layout_mode') {
      layoutMode = msg.height === 'allocated' ? 'allocated' : 'auto'
      if (layoutMode === 'auto') reportHeight(true)
      return
    }
    if (msg.type === 'view_sync' && msg.view) {
      view = msg.view
      render()
    }
  })

  post({ type: 'ready' })
})()
