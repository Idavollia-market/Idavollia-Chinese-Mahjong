/** 牌桌面板测试。从插件目录启动，使用发行 WASM 和 Playwright 验证不透明源 iframe 的握手、出牌与复盘。 */
const fs = require('node:fs'),
  assert = require('node:assert/strict'),
  path = require('node:path')
const { chromium } = require('playwright')
const qa = 'target/qa'
fs.mkdirSync(qa, { recursive: true })
let seed = 123n
const wasm = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync('plugin.wasm')), {
  atp: {
    host_log() {},
    host_rng_next_u64: () => (seed = BigInt.asUintN(64, seed * 6364136223846793005n + 1n)),
  },
}).exports
function invoke(op, input) {
  const b = Buffer.from(JSON.stringify(input)),
    ptr = wasm.atp_alloc(b.length)
  new Uint8Array(wasm.memory.buffer, ptr, b.length).set(b)
  const out = wasm.atp_call(op, ptr, b.length),
    addr = Number(out >> 32n),
    n = Number(out & 0xffffffffn)
  const msg = JSON.parse(Buffer.from(wasm.memory.buffer, addr, n).toString())
  wasm.atp_free(ptr, b.length)
  wasm.atp_free(addr, n)
  assert.equal(msg.status, 'ok', msg.message)
  return msg.value
}
function init(n = 4, config = { length: 'single' }) {
  const players = ['月见千夏', '松风', '岚山夜雨', '青叶']
    .slice(0, n)
    .map((display_name, i) => ({
      id: 'p' + i,
      display_name,
      seat_no: i + 1,
      player_type: i ? 'ai' : 'local_human',
    }))
  return invoke(1, { room_id: 'test', config, players, rng_seed: 1 }).state
}
let state = init(),
  seq = 1,
  presentation = null
const viewer = { viewer_id: 'p0', access: 'player' }
function project(who = viewer) {
  return { ...invoke(2, { state, viewer: who }), phase_seq: seq }
}
function step(action) {
  const actor_id = state.phase.active_speaker_id
  action ||= invoke(6, { state, actor_id })
  const out = invoke(4, { state, actor_id, action })
  state = out.state
  seq++
  presentation = invoke(9, {
    state,
    viewer,
    step_events: out.events.map((e) => ({ ...e, seq, created_at_ms: 0 })),
  })
}
const root = 'https://host.invalid/',
  bundle = 'https://atp-sandbox.invalid/test/ui_bundle/'
async function run(browser) {
  const hasTouch = process.env.PANEL_TOUCH !== '0'
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, hasTouch })
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', (e) => {
    console.error(e)
    errors.push(String(e))
  })
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.route('**/*', async (route) => {
    const url = route.request().url()
    if (url === root)
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><style>html,body{height:100%;overflow:hidden}body{margin:0}iframe{border:none;width:100%;height:100%}</style>
      <script>let calls=[];window.onmessage=e=>{if(e.origin==='null')calls.push(e.data)}</script>
      <iframe sandbox="allow-scripts" src="${bundle}index.html"></iframe>`,
      })
    const file = url.slice(bundle.length)
    if (!url.startsWith(bundle) || !file.match(/^[\w./-]+$/) || file.includes('..')) return route.abort()
    const csp = `sandbox allow-scripts;default-src 'none';script-src ${bundle};style-src ${bundle} 'unsafe-inline';img-src ${bundle} data:;base-uri 'none';form-action 'none'`
    return route.fulfill({
      path: path.join(process.env.ATP_ROOT || '.', 'ui_bundle', file),
      headers: { 'content-security-policy': csp, 'x-content-type-options': 'nosniff' },
    })
  })
  await page.goto(root)
  const panel = page.frames()[1]
  const send = (data) => page.evaluate((msg) => frames[0].postMessage(msg, '*'), data)
  const expectedLayout = [
    {
      component: 'layout',
      root: { kind: 'item', height: { vh: 100 }, content: { component: 'sandbox_panel' } },
    },
  ]
  const sync = async (view = project(), read_only = false, motion = null) => {
    assert.deepEqual(view.ui_directives, expectedLayout)
    await send({ type: 'view_sync', view, read_only, speed: 1, presentation: motion })
    await panel.waitForSelector('#center')
    await panel.evaluate(async () => {
      await Promise.all([...document.images].map((i) => i.decode()))
    })
  }
  const shot = async (name) => page.screenshot({ path: qa + '/' + name + '.png' })
  // 暗牌的牌背应高于落脚处。牌背的实际投影也要留在舞台内。
  const checkStanding = async (opponents) => {
    const racks = await panel.locator('.rack:not(.rack0)').evaluateAll((items) => {
      const stage = document.querySelector('#stage').getBoundingClientRect()
      return items.map((rack) => {
        const tiles = [...rack.querySelectorAll('.concealed .back')]
        return tiles.length > 0 && tiles.every((tile) => {
          const foot = tile.getBoundingClientRect()
          const back = tile.querySelector('i').getBoundingClientRect()
          return back.top < foot.top - foot.height / 3 &&
            back.left >= stage.left && back.right <= stage.right &&
            back.top >= stage.top && back.bottom <= stage.bottom
        })
      })
    })
    assert.equal(racks.length, opponents)
    assert.ok(racks.every(Boolean), '对手暗牌未立起或超出舞台')
  }
  const edits = () => page.evaluate(() => calls.filter((c) => c.type === 'action_update'))
  await page.waitForFunction(() => calls.find((c) => c.type === 'ready'))
  await send({ type: 'layout_mode', height: 'auto' })
  // 竖屏自动高度按竖屏比例上报，宽屏按 16:9 上报。
  await page.setViewportSize({ width: 320, height: 720 })
  await page.waitForFunction(() => calls.findLast((c) => c.type === 'resize')?.height === Math.round(320 * 1.48))
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.waitForFunction(() => calls.findLast((c) => c.type === 'resize')?.height === 720)
  await send({ type: 'layout_mode', height: 'allocated' })
  if (process.env.NATIVE_VIEW) {
    const filename = process.env.NATIVE_VIEW
    const opening = JSON.parse(fs.readFileSync(filename))
    await sync(opening)
    const exchange = opening.phase === 'exchange'
    if(exchange) {
      const h = opening.private_state.hand
      const suit = [0,1,2].find(k=>h.filter(t=>Math.floor(t/9)===k).length>=3)
      const ids=h.map((t,i)=>i).filter(i=>Math.floor(h[i]/9)===suit)
      for(const id of ids.slice(0,3)) await panel.locator('[data-hand="'+id+'"]').click()
    } else await panel.locator('[data-hand="4"]').click()
    await page.waitForFunction(() => calls.some(c => c.type === 'action_update'))
    assert.equal((await edits()).length, 1)
    const [action] = await edits()
    assert.equal(action.expected_phase_seq, opening.phase_seq)
    if(exchange) assert.equal(action.action_type,'exchange')
    else assert.equal(action.payload.tile, opening.private_state.hand[4])
    assert.deepEqual(errors, [])
    fs.writeFileSync(filename.replace(/\.json$/, '.action'), JSON.stringify(action))
    return
  }
  await sync()
  await shot('initial')
  const rulesButton = panel.getByRole('button', { name: '游戏规则' })
  const rules = panel.getByRole('dialog', { name: '游戏规则' })
  await panel.getByRole('button', { name: '牌桌设置' }).click()
  assert.equal(await panel.locator('[data-toggle=felt]').count(), 0)
  await panel.getByRole('button', { name: '关闭' }).click()
  let count = 0
  const latest = async () => {
    await page.waitForFunction((n) => calls.filter((c) => c.type === 'action_update').length >= n, ++count)
    assert.equal((await edits()).length, count)
    return (await edits()).at(-1)
  }
  const ready = async (edit) => {
    await send({ type: 'action_state', expected_phase_seq: seq, action_type: edit.action_type,
      draft_id: edit.request_id, payload: edit.payload, ready: true, busy: false })
    await panel.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    assert.equal(await panel.locator('#notice').textContent(), '')
    assert.doesNotMatch(await panel.locator('.hint').textContent(), /预填|再点/)
    assert.equal(await page.evaluate(() => calls.some(c => c.type === 'action_confirm')), false)
  }
  const first = panel.locator('[data-hand="0"]')
  // 竖屏改选和宿主回执不能撤下透视桌面、牌背或手牌，即使下一帧看起来完全一样。
  await page.setViewportSize({ width: 390, height: 760 })
  await panel.waitForSelector('#stage[data-layout=portrait]')
  const keepNodes = async (selector) => {
    const nodes = await panel.evaluateHandle((s) => [...document.querySelectorAll(s)], selector)
    assert.ok(await nodes.evaluate((items) => items.length > 0))
    return async () => assert.deepEqual(
      await nodes.evaluate((items) => items.filter((el) => !el.isConnected).map((el) => el.className || el.id).slice(0, 5)),
      [],
      '刷新时移除了 ' + selector,
    )
  }
  const checkDesk = await keepNodes('.plane, .inlay, #counter, .river, .rack, .seat')
  const checkBacks = await keepNodes('.rack:not(.rack0) .back')
  const checkHand = await keepNodes('[data-hand]')
  if (hasTouch) {
    const flat = await panel.evaluate(() => {
      const isFlat = (node, pseudo) => new DOMMatrix(getComputedStyle(node, pseudo).transform).is2D
      return [...document.querySelectorAll('.plane, .rack, .back i')].every(el => isFlat(el)) &&
        [...document.querySelectorAll('.back')].every(el => isFlat(el, '::before') && isFlat(el, '::after'))
    })
    assert.ok(flat, '触控桌面不应使用三维牌架或牌背')
  }
  const pick = (tile) => hasTouch ? tile.tap() : tile.click()
  await pick(first)
  await ready(await latest())
  await rulesButton.click()
  assert.match(await rules.textContent(), /大众麻将 · 1 局 · 3 番封顶/)
  assert.match(await rules.textContent(), /十三幺/)
  await shot('classic-rules')
  await page.keyboard.press('Escape')
  assert.equal(await rules.count(), 0)
  assert.equal(await first.evaluate((b) => b.classList.contains('selected')), true)
  const btn = panel.locator('[data-hand="4"]')
  await pick(btn)
  const changed = await latest()
  await ready(changed)
  await checkDesk()
  await checkBacks()
  await checkHand()
  await page.setViewportSize({ width: 1280, height: 720 })
  await panel.locator('[data-toggle=sort]').click()
  await panel.locator('[data-toggle=sort]').click()
  assert.equal(await panel.locator('[data-hand].selected').getAttribute('data-hand'), '4')
  await shot('selected')
  await send({ type: 'action_state', expected_phase_seq: seq, action_type: null, ready: false, busy: false })
  await panel.waitForSelector('[data-hand].selected', { state: 'detached' })
  await checkDesk()
  await checkBacks()
  await btn.click()
  const act = await latest()
  assert.equal(act.action_type, 'discard')
  assert.equal(act.expected_phase_seq, seq)
  assert.equal(act.payload.tile, project().private_state.hand[4])
  const choices = project().allowed_actions.find(a => a.action_type === 'discard').payload_schema.properties.tile.oneOf
  assert.ok(choices.some(v => v.const === act.payload.tile))
  // 草稿不会推进局面。模拟宿主确认期间的忙碌状态和随后到达的回执。
  assert.equal(state.data.p[0].river.length, 0)
  await send({ type: 'action_state', expected_phase_seq: seq, action_type: act.action_type,
    payload: act.payload, ready: true, busy: true })
  await panel.waitForFunction(() => document.querySelector('.hint')?.textContent.includes('处理中'))
  await send({ type: 'action_result', ok: true, request_id: act.request_id })
  assert.equal(await btn.getAttribute('aria-disabled'), 'true')
  await checkDesk()
  await checkBacks()
  await btn.click({ force: true })
  assert.equal((await edits()).length, count)
  step(act)
  await sync(project(), false, presentation)
  assert.equal(
    await panel.locator('[data-instance-id="river-0-0"]').getAttribute('data-tile'),
    String(act.payload.tile),
  )
  assert.equal(await panel.locator('[data-hand]').count(),13)
  await checkDesk()
  await checkBacks()
  await checkStanding(3)
  const finish = async label => {
    let n=0
    while (state.phase.name !== 'finished') {
      step()
      assert.ok(++n < 220)
    }
    await sync(project(),false,presentation)
    await panel.waitForSelector('#overlay [role=dialog]')
    await page.waitForTimeout(1400)
    await shot(label)
    console.log(label,n,state.data.result)
    if(state.data.wins.length){
      assert.equal(await panel.locator('.win-stamp').textContent(),'胡')
      await panel.locator('.account').click()
    }
    assert.equal(await panel.locator('.payment').count(),state.data.ledger.length)
    assert.equal(await panel.locator('.balance-row').count(),4)
  }
  await finish('classic-result')
  state = init(4,{mode:'sichuan'})
  seq++
  await sync()
  await panel.waitForSelector('[data-hand="0"]')
  const hand=project().private_state.hand
  const selected=hand.map((t,i)=>i).filter(i=>Math.floor(hand[i]/9)===Math.floor(hand[6]/9))
  const ids=selected.length>=3?selected:hand.map((t,i)=>i).filter(i=>Math.floor(hand[i]/9)===Math.floor(hand[0]/9))
  const checkExchange = await keepNodes('.plane, .rack, .rack .tile')
  for(const i of ids.slice(0,3))await panel.locator('[data-hand="'+i+'"]').click()
  const change=await latest()
  await ready(change)
  await checkExchange()
  assert.equal(change.action_type,'exchange')
  await rulesButton.click()
  assert.match(await rules.textContent(), /随机决定统一的换牌方向/)
  await rules.getByRole('button', { name: '关闭' }).click()
  assert.equal(await panel.locator('.selected').count(),3)
  await shot('exchange')
  step(change)
  for(let i=0;i<3;i++)step()
  await sync()
  await panel.waitForSelector('[data-act="missing_0"]')
  await shot('missing')
  const missing=Math.floor(project().private_state.hand[0]/9)
  await panel.locator('[data-act="missing_'+missing+'"]').click()
  step(await latest())
  for(let i=0;i<3;i++)step()
  await sync()
  await panel.waitForSelector('.tags b')
  assert.equal(await panel.locator('.tags b').count(),4)
  const playable=await panel.locator('[data-hand]:not([aria-disabled=true])').evaluateAll(btns=>btns.map(b=>+b.dataset.tile))
  assert.ok(playable.length && playable.every(t=>Math.floor(t/9)===missing))
  await shot('forced')
  const save=project()
  const stress = structuredClone(save)
  const opposite = stress.public_state.players[2]
  opposite.river = Array.from({ length: 23 }, (_, j) => j)
  opposite.count = 10
  opposite.sets = [{ kind: '加杠', tiles: [24, 24, 24, 24], from: 1, taken: 24 }]
  await sync(stress)
  const stacked = await panel.locator('.rack2 .stacked').boundingBox()
  const river = await panel.locator('.r2').boundingBox()
  assert.ok(stacked.y + stacked.height <= river.y, '加杠挡住对家牌河')
  const spec=project({viewer_id:'spectator',access:'spectator'})
  assert.equal(spec.private_state,null)
  await sync(spec,true)
  await panel.locator('[data-command="rotate"]').click()
  assert.equal(await panel.locator('[data-hand]').count(),0)
  await page.setViewportSize({width:800,height:450})
  await sync(save,true)
  await panel.waitForSelector('[data-hand]')
  assert.equal(await panel.locator('[data-hand]:not([aria-disabled])').count(),0)
  await page.setViewportSize({width:1280,height:720})
  const checkCornersClear = async (width, height) => {
    const cornerW = Math.min(130, width * 0.24)
    const cornerH = Math.min(54, height * 0.085)
    const hits = await panel
      .locator('.rack,.river,.switches,.tool-dock,.seat,#operations')
      .evaluateAll(
        (items, { width, cornerW, cornerH }) => {
          const overlaps = (r, x0, y0, x1, y1) => r.width > 0 && r.height > 0 && r.left < x1 && r.right > x0 && r.top < y1 && r.bottom > y0
          return items
            .map((el) => ({ cls: el.id || el.className, r: el.getBoundingClientRect().toJSON() }))
            .filter(
              ({ r }) =>
                overlaps(r, 0, 0, cornerW, cornerH) || overlaps(r, width - cornerW, 0, width, cornerH),
            )
        },
        { width, cornerW, cornerH },
      )
    assert.deepEqual(hits, [], `左右上角出现遮挡 (${width}x${height}): ${JSON.stringify(hits)}`)
  }
  for (const [label, width, height, expectedMode] of [
    ['ultrawide-1800', 1800, 820, 'desktop'],
    ['desktop-1440', 1440, 810, 'desktop'],
    ['laptop-1280', 1280, 648, 'desktop'],
    ['phone-land-844', 844, 351, 'compact'],
    ['tablet-768', 768, 920, 'tablet'],
    ['phone-port-390', 390, 760, 'portrait'],
  ]) {
    await page.setViewportSize({ width, height })
    await sync(save)
    await page.waitForTimeout(100)
    assert.equal(await panel.locator('#stage').getAttribute('data-layout'), expectedMode, label)
    await shot('table-' + label)
    await checkStanding(3)
    await checkCornersClear(width, height)
    await rulesButton.click()
    const text = await rules.textContent()
    assert.match(text, /四川血战到底/)
    assert.match(text, /本局统一换给[下对上]家/)
    assert.doesNotMatch(text, /十三幺/)
    if (label === 'laptop-1280' || label === 'phone-port-390') await shot('sichuan-rules-' + label)
    await rules.getByText('开杠与结算').scrollIntoViewIfNeeded()
    await rules.getByRole('button', { name: '关闭' }).click()
    assert.equal(await rules.count(), 0)
    const boxes = await panel
      .locator('.rack,.river,.switches,.tool-dock')
      .evaluateAll((items) =>
        items
          .map((el) => el.getBoundingClientRect().toJSON())
          .filter((r) => r.width > 0 && r.height > 0),
      )
    assert.ok(
      boxes.every((r) => r.left >= -2 && r.right <= width + 2 && r.top >= -2 && r.bottom <= height + 2),
      `${label}: ${JSON.stringify(boxes)}`,
    )
  }
  await page.setViewportSize({width:1280,height:720})
  await finish('sichuan-result')
  await sync(save,true)
  await panel.waitForSelector('#overlay [role=dialog]', { state: 'detached' })
  assert.equal(await panel.locator('.rack:not(.rack0) .concealed [data-tile]').count(), 0, '回看时残留摊开的对手牌面')
  await checkStanding(3)

  assert.deepEqual(errors,[])
  console.log('牌桌多尺寸、两种玩法规则、左右上角净空、结算、观战、只读跳转通过')
}
chromium.launch({headless:true, executablePath:process.env.CHROMIUM})
.then(async browser=>{try{await run(browser)}finally{await browser.close()}})
.catch(e=>{console.error(e);process.exitCode=1})
