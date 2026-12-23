// 从插件目录启动。直接调用发行 WASM，模拟不透明源 iframe 的握手、出牌与复盘。
// 依赖 Node 及本地 playwright。截图只保存在 target，随 npm 脚本及 Rust 源码一并排除出包。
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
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
      root: {
        kind: 'column',
        gap: 'md',
        children: [
          { kind: 'item', height: { vh: 90 }, content: { component: 'sandbox_panel' } },
          {
            kind: 'row',
            key: 'off_table',
            gap: 'md',
            collapse: 'wrap',
            children: [
              { kind: 'item', width: { fr: 1 }, min_width: 300, content: { component: 'sandbox_panel', panel_id: 'ledger' } },
              { kind: 'item', width: { fr: 1 }, min_width: 300, content: { component: 'sandbox_panel', panel_id: 'standings' } },
              { kind: 'item', width: { fr: 1 }, min_width: 300, content: { component: 'sandbox_panel', panel_id: 'rules' } },
            ],
          },
        ],
      },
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
  await first.click()
  await ready(await latest())
  assert.equal(await first.evaluate((b) => b.classList.contains('selected')), true)
  const btn = panel.locator('[data-hand="4"]')
  await btn.click()
  const changed = await latest()
  await ready(changed)
  await panel.locator('[data-toggle=sort]').click()
  await panel.locator('[data-toggle=sort]').click()
  assert.equal(await panel.locator('[data-hand].selected').getAttribute('data-hand'), '4')
  await shot('selected')
  await send({ type: 'action_state', expected_phase_seq: seq, action_type: null, ready: false, busy: false })
  await panel.waitForSelector('[data-hand].selected', { state: 'detached' })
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
  await btn.click({ force: true })
  assert.equal((await edits()).length, count)
  step(act)
  await sync(project(), false, presentation)
  assert.equal(
    await panel.locator('[data-instance-id="river-0-0"]').getAttribute('data-tile'),
    String(act.payload.tile),
  )
  assert.equal(await panel.locator('[data-hand]').count(),13)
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
  }
  await finish('classic-result')
  state = init(4,{mode:'sichuan'})
  seq++
  await sync()
  await panel.waitForSelector('[data-hand="0"]')
  const hand=project().private_state.hand
  const selected=hand.map((t,i)=>i).filter(i=>Math.floor(hand[i]/9)===Math.floor(hand[6]/9))
  const ids=selected.length>=3?selected:hand.map((t,i)=>i).filter(i=>Math.floor(hand[i]/9)===Math.floor(hand[0]/9))
  for(const i of ids.slice(0,3))await panel.locator('[data-hand="'+i+'"]').click()
  const change=await latest()
  await ready(change)
  assert.equal(change.action_type,'exchange')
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
  const finishedView = project()
  await sync(save,true)

  // 独立验证 ledger / standings / rules 三个自定义沙盒面板的并发握手、resize 上报与宽窄屏自动折行。
  const panelsPage = await browser.newPage({ viewport: { width: 1280, height: 640 } })
  panelsPage.on('pageerror', (e) => errors.push(String(e)))
  panelsPage.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  const panelIds = ['ledger', 'standings', 'rules']
  await panelsPage.route('**/*', async (route) => {
    const url = route.request().url()
    if (url === root)
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><style>html,body{margin:0;padding:12px;background:#061717;box-sizing:border-box}.row{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;align-items:start}iframe{border:none;width:100%;height:320px;display:block}</style>
        <script>
          window.readyCount=0; window.resized={};
          window.onmessage=e=>{
            if(e.origin!=='null') return;
            const ifr=[...document.querySelectorAll('iframe')].find(f=>f.contentWindow===e.source);
            if(!ifr) return;
            if(e.data?.type==='ready') window.readyCount++;
            if(e.data?.type==='resize'){ ifr.style.height=e.data.height+'px'; window.resized[ifr.dataset.id]=e.data.height; }
          };
        </script>
        <div class="row">${panelIds.map((id) => `<iframe data-id="${id}" sandbox="allow-scripts" src="${bundle}${id}.html"></iframe>`).join('')}</div>`,
      })
    const file = url.slice(bundle.length)
    if (!url.startsWith(bundle) || !file.match(/^[\w./-]+$/) || file.includes('..')) return route.abort()
    const csp = `sandbox allow-scripts;default-src 'none';script-src ${bundle};style-src ${bundle} 'unsafe-inline';img-src ${bundle} data:;base-uri 'none';form-action 'none'`
    return route.fulfill({
      path: path.join(process.env.ATP_ROOT || '.', 'ui_bundle', file),
      headers: { 'content-security-policy': csp, 'x-content-type-options': 'nosniff' },
    })
  })
  await panelsPage.goto(root)
  await panelsPage.waitForFunction(() => window.readyCount === 3)
  await panelsPage.evaluate((v) => {
    for (const f of document.querySelectorAll('iframe')) {
      f.contentWindow.postMessage({ type: 'layout_mode', height: 'auto' }, '*')
      f.contentWindow.postMessage({ type: 'view_sync', view: v, read_only: false, speed: 1, presentation: null }, '*')
    }
  }, finishedView)
  await panelsPage.waitForFunction(() => Object.keys(window.resized).length === 3 && Object.values(window.resized).every((h) => h > 100))
  const [ledgerF, standingsF, rulesF] = panelsPage.frames().slice(1)
  await ledgerF.waitForSelector('.card')
  await standingsF.waitForSelector('.rank-item')
  await rulesF.waitForSelector('.fan-chip')
  assert.equal(await ledgerF.locator('.ledger-row').count(), finishedView.public_state.ledger.length)
  assert.ok((await rulesF.locator('.fan-chip').count()) >= 5)
  await panelsPage.waitForTimeout(120)
  await panelsPage.screenshot({ path: qa + '/panels-desktop.png', fullPage: true })
  await panelsPage.setViewportSize({ width: 390, height: 1100 })
  await panelsPage.waitForTimeout(180)
  await panelsPage.screenshot({ path: qa + '/panels-mobile.png', fullPage: true })
  await panelsPage.close()

  assert.deepEqual(errors,[])
  console.log('牌桌多尺寸、左右上角净空、结算、观战、只读跳转及三独立面板通过')
}
chromium.launch({headless:true, executablePath:process.env.CHROMIUM})
.then(async browser=>{try{await run(browser)}finally{await browser.close()}})
.catch(e=>{console.error(e);process.exitCode=1})
