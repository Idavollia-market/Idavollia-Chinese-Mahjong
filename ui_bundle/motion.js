// 动画只移动当前帧的实体，绝不复制手牌或在 DOM 里保留旧视角的牌面。
const Motion = (() => {
  const stage = document.querySelector('#stage'),
    effects = document.querySelector('#effects')
  const all = (s) => [...document.querySelectorAll(s)]
  const scale = () => stage.getBoundingClientRect().width / (stage.offsetWidth || 1920)
  const center = (node) => {
    const r = node.getBoundingClientRect()
    return [r.left + r.width / 2, r.top + r.height / 2]
  }
  const history = new Set()
  let audio,
    running = []
  function unlock() {
    if (!window.AudioContext) return
    try {
      audio ||= new AudioContext()
      if (audio.state === 'suspended') audio.resume().catch(() => {})
    } catch {
      audio = null
    }
  }
  function clack(draw) {
    if (audio?.state !== 'running') return
    const at = audio.currentTime
    for (const [pitch, delay, volume] of [
      [790, 0, 0.09],
      [2190, 0.001, 0.045],
      [1250, 0.022, 0.04],
    ]) {
      const oscillator = audio.createOscillator(),
        amp = audio.createGain()
      const start = at + delay
      oscillator.frequency.value = draw ? pitch * 0.78 : pitch
      amp.gain.setValueAtTime(draw ? volume / 2 : volume, start)
      amp.gain.exponentialRampToValueAtTime(0.0001, start + 0.068)
      oscillator.connect(amp).connect(audio.destination)
      oscillator.start(start)
      oscillator.stop(start + 0.07)
    }
  }
  function stop() {
    for (const a of running) a.cancel()
    running = []
    effects.replaceChildren()
  }
  function capture() {
    const hand = all('[data-hand]').map((el) => ({
      tile: el.dataset.tile,
      xy: center(el),
      chosen: el.classList.contains('selected'),
    }))
    return { hand, racks: all('.rack').map(center), melds: all('.rack .meld').map((el) => el.innerHTML) }
  }
  function play(batch, prev, opt, speed) {
    if (history.has(batch.batch_id)) return
    history.add(batch.batch_id)
    if (history.size > 128) history.delete(history.values().next().value)
    const reduced = opt.reduced || matchMedia('(prefers-reduced-motion: reduce)').matches
    const rate = Math.min(8, Math.max(0.25, opt.speed * speed))
    const animate = (el, frames, duration, delay = 0) => {
      if (!el || reduced) return
      running.push(
        el.animate(frames, {
          duration: duration / rate,
          delay: delay / rate,
          easing: 'cubic-bezier(.22,.6,.3,1)',
          fill: 'backwards',
        }),
      )
    }
    const fly = (el, source, ms) => {
      if (!el || !source) return
      const [x, y] = center(el)
      const rotation = [0, 90, 180, -90][Number(el.closest('.river')?.classList[1].slice(1)) || 0]
      const a = (rotation * Math.PI) / 180
      const dx = (source[0] - x) / scale(),
        dy = (source[1] - y) / scale()
      const tx = dx * Math.cos(a) - dy * Math.sin(a),
        ty = dx * Math.sin(a) + dy * Math.cos(a)
      animate(el, [{ transform: `translate(${tx}px,${ty}px) scale(1.13)` }, { transform: 'none' }], ms)
    }
    for (const cue of batch.cues) {
      const ms = cue.hold_ms || 250
      if (cue.kind === 'move') {
        const el = all('[data-instance-id]').find((t) => t.dataset.instanceId === cue.to.id)
        if (!el) continue
        const i = Number(cue.to.id.split('-')[1])
        const self = document.querySelector(`[data-rack="${i}"] [data-hand]`)
        const index = self ? prev.hand.findIndex((t) => t.chosen && t.tile === el.dataset.tile) : -1
        const j = index < 0 && self ? prev.hand.findIndex((t) => t.tile === el.dataset.tile) : index
        const source = j >= 0 ? prev.hand.splice(j, 1)[0].xy : prev.racks[i]
        fly(el, source, ms)
        if (opt.sound) clack(false)
      }
      if (cue.kind === 'draw') {
        const el = document.querySelector('.rack0 .drawn')
        animate(
          el,
          [
            { opacity: 0, transform: 'translate(30px,-42px)' },
            { opacity: 1, transform: 'none' },
          ],
          ms,
        )
        if (opt.sound) clack(true)
      }
      if (cue.kind === 'count') {
        const delay = batch.cues.find((c) => c.kind === 'badge')?.hold_ms || 0
        animate(document.querySelector('.veil'), [{ opacity: 0 }, { opacity: 1 }], 280, delay * 0.75)
        animate(
          document.querySelector('.win-banner'),
          [
            { opacity: 0, transform: 'translateY(26px) scale(0.97)' },
            { opacity: 1, transform: 'none' },
          ],
          360,
          delay * 0.78,
        )
        const rows = all('.yaku-row')
        rows.forEach((el, k) =>
          animate(
            el,
            [
              { opacity: 0, transform: 'translateX(-24px)' },
              { opacity: 1, transform: 'none' },
            ],
            260,
            delay * 0.85 + k * 55,
          ),
        )
        const sealDelay = delay * 0.9 + Math.min(rows.length, 6) * 55
        animate(
          document.querySelector('.han-seal'),
          [
            { opacity: 0, transform: 'scale(1.38)' },
            { opacity: 1, transform: 'scale(1)' },
          ],
          380,
          sealDelay,
        )
        for (const el of all('.dialog h3 em, .win-level, .win-points'))
          animate(
            el,
            [
              { opacity: 0, transform: 'scale(1.45)', filter: 'brightness(2.4)' },
              { opacity: 1, transform: 'scale(1)', filter: 'brightness(1)' },
            ],
            520,
            sealDelay + 70,
          )
        for (const el of all('.rank em'))
          animate(
            el,
            [
              { opacity: 0, transform: 'translateY(24px)' },
              { opacity: 1, transform: 'none' },
            ],
            ms,
            delay,
          )
      }
      if (cue.kind !== 'badge' || reduced) continue
      if (['吃', '碰', '明杠', '加杠', '暗杠'].includes(cue.title)) {
        for (const el of all('.rack .meld')) {
          if (!prev.melds.includes(el.innerHTML))
            animate(
              el,
              [
                { filter: 'brightness(1.5)', transform: 'translateY(-16px)' },
                { filter: 'none', transform: 'none' },
              ],
              ms,
            )
        }
      }
      if (cue.title === '开局') {
        for (const el of all('.concealed .tile'))
          animate(
            el,
            [
              { opacity: 0, transform: 'translateY(-35px)' },
              { opacity: 1, transform: 'none' },
            ],
            250,
            Number(el.dataset.hand || 0) * 65,
          )
        continue
      }
      const label = document.createElement('div')
      label.className = 'declaration' + (/胡牌|自摸/.test(cue.title) ? ' red' : '')
      label.textContent = cue.title
      effects.append(label)
      animate(
        label,
        [
          { opacity: 0, transform: 'scale(1.5)' },
          { opacity: 1, transform: 'scale(1)', offset: 0.23 },
          { opacity: 1, offset: 0.72 },
          { opacity: 0 },
        ],
        ms,
      )
      running.at(-1).onfinish = () => effects.replaceChildren()
      for (let j = 0; j < 28; j++) {
        const p = document.createElement('i')
        p.className = 'spark'
        effects.append(p)
        animate(
          p,
          [
            { transform: `rotate(${j * 137}deg) translateX(80px)` },
            { opacity: 0, transform: `rotate(${j * 137}deg) translateX(${320 + j * 15}px)` },
          ],
          ms,
        )
      }
      if (opt.sound) clack(false)
    }
    if (batch.cues.some((c) => c.title === '开局')) return
    for (const el of all('[data-hand]:not(.drawn)')) {
      const j = prev.hand.findIndex((t) => t.tile === el.dataset.tile)
      if (j >= 0) fly(el, prev.hand.splice(j, 1)[0].xy, 150)
    }
  }
  function playDraw(opt, speed) {
    const reduced = opt.reduced || matchMedia('(prefers-reduced-motion: reduce)').matches
    const rate = Math.min(8, Math.max(0.25, opt.speed * speed))
    const el = document.querySelector('.rack0 .drawn')
    if (el && !reduced) {
      running.push(
        el.animate(
          [
            { opacity: 0, transform: 'translate(30px,-42px)' },
            { opacity: 1, transform: 'none' },
          ],
          {
            duration: 200 / rate,
            easing: 'cubic-bezier(.22,.6,.3,1)',
            fill: 'backwards',
          },
        ),
      )
    }
    if (opt.sound) clack(true)
  }
  return { unlock, stop, capture, play, playDraw, reset: () => history.clear() }
})()
