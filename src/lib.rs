//! 中国麻将。大众与四川共用牌型拆解和响应队列。
use plugin_sdk::{AtpPlugin, PluginRng, abi::*, export_plugin};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
mod view;
type T = u8;
const WIND: [&str; 4] = ["东", "南", "西", "北"];

const SUIT: [&str; 3] = ["万", "筒", "条"];
fn name(n: T) -> String {
    if n >= 27 {
        return ["东", "南", "西", "北", "白", "发", "中"][(n - 27) as usize].into();
    }
    format!("{}{}", n % 9 + 1, SUIT[(n / 9) as usize])
}
fn names(h: &[T]) -> String {
    h.iter().copied().map(name).collect::<Vec<_>>().join(" ")
}
fn unique(h: &[T]) -> Vec<T> {
    let mut v = h.to_vec();
    v.sort_unstable();
    v.dedup();
    v
}
fn take(h: &mut Vec<T>, t: T) {
    let i = h.iter().rposition(|&a| a == t).unwrap();
    h.remove(i);
}
fn count(h: &[T]) -> [u8; 34] {
    let mut c = [0; 34];
    for &t in h {
        c[t as usize] += 1
    }
    c
}
// 每次只尝试最小剩余牌的刻子和顺子，避免枚举所有排列。
fn groups(mut c: [T; 34], mut i: usize) -> bool {
    while i < 34 && c[i] == 0 {
        i += 1
    }
    if i == 34 {
        return true;
    }
    if c[i] >= 3 {
        c[i] -= 3;
        if groups(c, i) {
            return true;
        }
        c[i] += 3
    }
    if i < 27 && i % 9 < 7 && c[i + 1] > 0 && c[i + 2] > 0 {
        c[i] -= 1;
        c[i + 1] -= 1;
        c[i + 2] -= 1;
        return groups(c, i);
    }
    false
}
#[derive(Default, Serialize, Deserialize, Clone, Copy)]
struct Options {
    sichuan: bool,
    multi_ron: bool,
    cap: u8,
    length: u32,
}
impl Options {
    fn read(v: &Value) -> Result<Self, AbiError> {
        let err = || AbiError::new("config", "请检查玩法、局数、封顶番数和一炮多响设置");
        if !v.is_null() && !v.is_object() {
            return Err(err());
        }
        if v.as_object().is_some_and(|o| {
            o.keys()
                .any(|k| !matches!(k.as_str(), "mode" | "length" | "cap" | "multi_ron"))
        }) {
            return Err(err());
        }
        let pick = |k: &str, choices: &[&str]| match v.get(k) {
            None => Ok(0),
            Some(x) => choices.iter().position(|s| x == s).ok_or_else(err),
        };
        Ok(Self {
            sichuan: pick("mode", &["classic", "sichuan"])? == 1,
            length: [1, 4, 8, 16][pick("length", &["single", "four", "eight", "sixteen"])?],
            cap: [3, 4, 6][pick("cap", &["three", "four", "six"])?],
            multi_ron: v
                .get("multi_ron")
                .map_or(Some(true), Value::as_bool)
                .ok_or_else(err)?,
        })
    }
}
#[derive(Serialize, Deserialize, Clone)]
struct Set {
    kind: String,
    tiles: Vec<T>,
    from: usize,
    taken: T,
}
#[derive(Default, Serialize, Deserialize, Clone)]
struct Seat {
    hand: Vec<T>,
    river: Vec<T>,
    called: Vec<usize>,
    sets: Vec<Set>,
    sent: Vec<T>,
    received: Vec<T>,
    missing: Option<T>,
    won: bool,
}
const ORPHANS: [usize; 13] = [0, 8, 9, 17, 18, 26, 27, 28, 29, 30, 31, 32, 33];
#[derive(PartialEq)]
enum Shape {
    Regular,
    Pairs,
    Orphans,
}
fn shape(mut c: [T; 34], closed: bool) -> Option<Shape> {
    if closed {
        if c.iter().all(|x| x % 2 == 0) {
            return Some(Shape::Pairs);
        }
        if ORPHANS.iter().all(|&i| c[i] > 0) && ORPHANS.iter().any(|&i| c[i] == 2) {
            return Some(Shape::Orphans);
        }
    }
    for i in 0..34 {
        if c[i] >= 2 {
            c[i] -= 2;
            if groups(c, 0) {
                return Some(Shape::Regular);
            }
            c[i] += 2
        }
    }
    None
}
impl Seat {
    fn forced(&self) -> bool {
        self.hand.iter().any(|t| self.missing == Some(t / 9))
    }
    fn waits(&self, h: &[T], end: T) -> Vec<T> {
        if self.won
            || h.len() + 3 * self.sets.len() != 13
            || h.iter().any(|t| self.missing == Some(t / 9))
        {
            return vec![];
        }
        let c = count(h);
        let mut total = c;
        for m in &self.sets {
            for &t in &m.tiles {
                total[t as usize] += 1
            }
        }
        (0..end)
            .filter(|&t| {
                if self.missing == Some(t / 9) || total[t as usize] >= 4 {
                    return false;
                }
                let mut d = c;
                d[t as usize] += 1;
                shape(d, self.sets.is_empty()).is_some()
            })
            .collect()
    }
    fn exchanges(&self) -> Vec<Act> {
        let mut result = vec![];
        for (i, &a) in self.hand.iter().enumerate() {
            for (j, &b) in self.hand.iter().enumerate().skip(i + 1) {
                for &c in &self.hand[j + 1..] {
                    if a / 9 == c / 9 {
                        result.push(Exchange([a, b, c]))
                    }
                }
            }
        }
        result.sort();
        result.dedup();
        result
    }
}
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Act {
    Exchange([T; 3]),
    Missing(T),
    Discard(T),
    Tsumo,
    Ron,
    Pass,
    Next,
    Closed(T),
    Add(T),
    Call(String, Vec<T>),
}
use Act::*;
#[derive(Serialize, Deserialize)]
struct Win {
    seat: usize,
    tile: T,
    tsumo: bool,
    source: usize,
    items: Vec<(String, u8)>,
    fan: u8,
    unit: i32,
    points: i32,
}
#[derive(Serialize, Deserialize)]
struct Entry {
    seat: usize,
    kind: String,
    tile: T,
    payers: Vec<usize>,
    unit: i32,
}
#[derive(Default, Serialize, Deserialize)]
struct Game {
    room: String,
    seats: Vec<PlayerSeatView>,
    options: Options,
    serial: u32,
    points: [i32; 4],
    delta: [i32; 4],
    ledger: Vec<Entry>,
    wins: Vec<Win>,
    p: [Seat; 4],
    wall: Vec<T>,
    turn: usize,
    draw: Option<T>,
    supplement: bool,
    setup: usize,
    direction: usize,
    last: Option<T>,
    rob: bool,
    queue: Vec<(usize, Vec<Act>)>,
    accepted: Vec<usize>,
    note: String,
    result: String,
    done: bool,
}
impl Game {
    fn dealer(&self) -> usize {
        (self.serial as usize - 1) % 4
    }
    fn wind(&self, i: usize) -> usize {
        (i + 4 - self.dealer()) % 4
    }
    fn seat_name(&self, i: usize) -> &'static str {
        WIND[self.wind(i)]
    }
    fn actor(&self) -> usize {
        self.queue.first().map_or(self.turn, |x| x.0)
    }
    fn end(&self) -> T {
        if self.options.sichuan { 27 } else { 34 }
    }
    fn phase(&self) -> Phase {
        Phase {
            name: if self.done {
                "finished"
            } else if !self.result.is_empty() {
                "settle"
            } else if self.setup < 4 {
                "exchange"
            } else if self.setup < 8 {
                "missing"
            } else if self.queue.is_empty() {
                "play"
            } else {
                "claim"
            }
            .into(),
            round_num: self.serial,
            floor_mode: FloorMode::Sequential,
            active_speaker_id: (!self.done).then(|| self.seats[self.actor()].actor_id.clone()),
        }
    }
    fn deal(&mut self, rng: &mut impl PluginRng) {
        *self = Self {
            room: std::mem::take(&mut self.room),
            seats: std::mem::take(&mut self.seats),
            options: self.options,
            serial: self.serial + 1,
            points: self.points,
            ..Default::default()
        };
        self.turn = self.dealer();
        self.wall = (0..self.end()).flat_map(|t| [t; 4]).collect();
        rng.shuffle(&mut self.wall);
        for p in &mut self.p {
            p.hand = self.wall.split_off(self.wall.len() - 13);
            p.hand.sort_unstable()
        }
        if self.options.sichuan {
            self.note = "各选三张同花色牌".into()
        } else {
            self.setup = 8;
            self.draw_tile(false)
        }
    }
    fn prepare(&mut self, a: Act, rng: &mut impl PluginRng) {
        match a {
            Exchange(v) => self.p[self.turn].sent = v.to_vec(),
            Missing(m) => self.p[self.turn].missing = Some(m),
            _ => unreachable!(),
        }
        self.setup += 1;
        self.turn = (self.turn + 1) % 4;
        if self.setup == 4 {
            self.direction = rng.gen_range_usize(1..4);
            // 四家全部提交后才交换，定缺也在全部选定后统一公开。
            for i in 0..4 {
                let incoming = self.p[(i + 4 - self.direction) % 4].sent.clone();
                let p = &mut self.p[i];
                for &t in &p.sent {
                    take(&mut p.hand, t)
                }
                p.received = incoming;
                p.hand.extend(&p.received);
                p.hand.sort_unstable()
            }
            self.note = "选择定缺花色".into();
        } else if self.setup == 8 {
            self.draw_tile(false)
        }
    }
    fn draw_tile(&mut self, supplement: bool) {
        self.last = None;
        self.rob = false;
        self.supplement = supplement;
        let t = if supplement {
            self.wall.remove(0)
        } else {
            self.wall.pop().unwrap()
        };
        self.draw = Some(t);
        let h = &mut self.p[self.turn].hand;
        h.sort_unstable();
        h.push(t);
        self.note = format!(
            "{}家{}",
            self.seat_name(self.turn),
            if supplement { "杠后补牌" } else { "摸牌" }
        )
    }
    fn actions(&self) -> Vec<Act> {
        if self.done {
            return vec![];
        }
        if !self.result.is_empty() {
            return vec![Next];
        }
        if let Some((_, a)) = self.queue.first() {
            return a.clone();
        }
        let p = &self.p[self.turn];
        if self.setup < 4 {
            return p.exchanges();
        }
        if self.setup < 8 {
            return (0..3).map(Missing).collect();
        }
        let forced = p.forced();
        let mut a = vec![];
        if self.draw.is_some() && !forced {
            let c = count(&p.hand);
            if shape(c, p.sets.is_empty()).is_some() {
                a.push(Tsumo)
            }
            if !self.wall.is_empty() {
                for x in unique(&p.hand) {
                    if c[x as usize] == 4 {
                        a.push(Closed(x))
                    }
                    if p.sets.iter().any(|m| m.kind == "碰" && m.taken == x) {
                        a.push(Add(x))
                    }
                }
            }
        }
        for t in unique(&p.hand) {
            if !forced || p.missing == Some(t / 9) {
                a.push(Discard(t))
            }
        }
        a
    }
    // 胡牌窗口按距出牌人的顺序排列，之后才允许碰杠、吃。
    fn ask(&mut self, t: T, rob: bool) {
        self.draw = None;
        self.last = Some(t);
        self.rob = rob;
        self.note = format!(
            "{}家{} {}",
            self.seat_name(self.turn),
            if rob { "加杠" } else { "打出" },
            name(t)
        );
        let mut calls = vec![];
        let mut chi = vec![];
        for d in 1..=3 {
            let i = (self.turn + d) % 4;
            let p = &self.p[i];
            if p.won || p.forced() || p.missing == Some(t / 9) {
                continue;
            }
            let mut c = count(&p.hand);
            let n = c[t as usize];
            c[t as usize] += 1;
            if shape(c, p.sets.is_empty()).is_some() {
                self.queue.push((i, vec![Ron, Pass]))
            }
            if rob || self.wall.is_empty() {
                continue;
            }
            if n >= 2 {
                let mut opts = vec![Call("碰".into(), vec![t; 2])];
                if n == 3 {
                    opts.push(Call("明杠".into(), vec![t; 3]))
                }
                opts.push(Pass);
                calls.push((i, opts))
            }
            if !self.options.sichuan && d == 1 && t < 27 {
                for start in t.saturating_sub(2)..=t {
                    if start / 9 != t / 9 || start % 9 > 6 {
                        continue;
                    }
                    let pair: Vec<_> = (start..=start + 2).filter(|&x| x != t).collect();
                    if pair.iter().all(|&x| c[x as usize] > 0) {
                        chi.push(Call("吃".into(), pair))
                    }
                }
            }
        }
        self.queue.extend(calls);
        if !chi.is_empty() {
            chi.push(Pass);
            self.queue.push(((self.turn + 1) % 4, chi))
        }
        self.advance()
    }
    fn advance(&mut self) {
        if !self.accepted.is_empty()
            && (!self.options.multi_ron
                || !self.queue.first().is_some_and(|(_, a)| a.contains(&Ron)))
        {
            self.queue.clear();
            self.resolve(false);
            return;
        }
        if !self.queue.is_empty() {
            return;
        }
        if self.rob {
            let t = self.last.unwrap();
            let p = &mut self.p[self.turn];
            take(&mut p.hand, t);
            let m = p
                .sets
                .iter_mut()
                .find(|m| m.kind == "碰" && m.taken == t)
                .unwrap();
            m.tiles.push(t);
            m.kind = "加杠".into();
            self.kong(t, "加杠", None)
        } else {
            self.next_draw()
        }
    }
    fn next_draw(&mut self) {
        if self.wall.is_empty() {
            self.finish("牌墙摸尽");
            return;
        }
        self.turn = (self.turn + 1) % 4;
        while self.p[self.turn].won {
            self.turn = (self.turn + 1) % 4
        }
        self.draw_tile(false)
    }
    fn pay(&mut self, seat: usize, kind: &str, tile: T, from: Option<usize>, unit: i32) -> i32 {
        let payers: Vec<_> = match from {
            Some(i) => vec![i],
            None => (0..4).filter(|&i| i != seat && !self.p[i].won).collect(),
        };
        let earned = unit * payers.len() as i32;
        for &i in &payers {
            self.delta[i] -= unit;
            self.points[i] -= unit
        }
        self.delta[seat] += earned;
        self.points[seat] += earned;
        self.ledger.push(Entry {
            seat,
            kind: kind.into(),
            tile,
            payers,
            unit,
        });
        earned
    }
    fn kong(&mut self, t: T, k: &str, from: Option<usize>) {
        self.pay(self.turn, k, t, from, if k == "加杠" { 1 } else { 2 });
        self.draw_tile(true)
    }
    fn finish(&mut self, reason: &str) {
        self.result = format!("{} · {} 家胡牌", reason, self.wins.len());
        self.done = self.serial >= self.options.length;
        self.turn = self.dealer();
        self.draw = None;
        self.last = None;
        self.rob = false
    }
    fn play(&mut self, a: Act, rng: &mut impl PluginRng) {
        let i = self.actor();
        match a {
            Next => self.deal(rng),
            Exchange(_) | Missing(_) => self.prepare(a, rng),
            Discard(t) => {
                take(&mut self.p[i].hand, t);
                self.p[i].river.push(t);
                self.ask(t, false)
            }
            Pass | Ron => {
                self.queue.remove(0);
                if a == Ron {
                    self.accepted.push(i)
                }
                self.advance()
            }
            Tsumo => {
                self.accepted.push(i);
                self.resolve(true)
            }
            Add(t) => self.ask(t, true),
            Closed(t) => {
                let p = &mut self.p[i];
                for _ in 0..4 {
                    take(&mut p.hand, t)
                }
                p.sets.push(Set {
                    kind: "暗杠".into(),
                    tiles: vec![t; 4],
                    from: i,
                    taken: t,
                });
                self.kong(t, "暗杠", None)
            }
            Call(kind, mut tiles) => {
                let from = self.turn;
                let t = self.last.take().unwrap();
                self.queue.clear();
                let source = &mut self.p[from];
                source.called.push(source.river.len());
                self.turn = i;
                self.supplement = false;
                let p = &mut self.p[i];
                for &x in &tiles {
                    take(&mut p.hand, x)
                }
                tiles.push(t);
                tiles.sort_unstable();
                p.sets.push(Set {
                    kind: kind.clone(),
                    tiles,
                    from,
                    taken: t,
                });
                if kind == "明杠" {
                    self.kong(t, &kind, Some(from))
                } else {
                    self.note = format!("{}家{} {}", self.seat_name(i), kind, name(t))
                }
            }
        }
    }
}
mod scoring;
/// 中国麻将插件入口。
#[derive(Default)]
pub struct Mahjong;
export_plugin!(Mahjong);
#[cfg(test)]
mod tests;
