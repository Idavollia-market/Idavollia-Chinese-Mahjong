//! 简易翻倍。每一笔支付记录付款人、收款人和单价，已胡玩家不再收付。
use super::*;
impl Game {
    fn patterns(&self, i: usize, t: T, tsumo: bool) -> Vec<(String, u8)> {
        let p = &self.p[i];
        let mut h = p.hand.clone();
        if !tsumo {
            h.push(t)
        }
        let c = count(&h);
        let mut v = vec![];
        match shape(c, p.sets.is_empty()).expect("只结算合法胡牌") {
            Shape::Pairs => v.push(("七对".into(), 2)),
            Shape::Orphans => v.push(("十三幺".into(), 5)),
            Shape::Regular
                if p.sets.iter().all(|m| m.kind != "吃")
                    && c.iter().all(|&x| matches!(x, 0 | 2 | 3))
                    && c.iter().filter(|&&x| x == 2).count() == 1 =>
            {
                v.push(("碰碰胡".into(), 1))
            }
            _ => {}
        }
        for m in &p.sets {
            h.extend(&m.tiles)
        }
        let mut suits = [false; 4];
        for x in h {
            suits[(x / 9) as usize] = true
        }
        match (suits[..3].iter().filter(|x| **x).count(), suits[3]) {
            (0, true) => v.push(("字一色".into(), 4)),
            (1, false) => v.push(("清一色".into(), 2)),
            (1, true) => v.push(("混一色".into(), 1)),
            _ => {}
        }
        if v.is_empty() {
            v.push(("平胡".into(), 0))
        }
        if tsumo && self.supplement {
            v.push(("杠上开花".into(), 1))
        }
        if self.rob {
            v.push(("抢杠胡".into(), 1))
        }
        v
    }
    pub(super) fn resolve(&mut self, tsumo: bool) {
        let source = self.turn;
        let t = if tsumo {
            self.draw.take()
        } else {
            self.last.take()
        }
        .unwrap();
        // 抢杠只取走第四张，保留原碰牌，不记加杠分。
        if self.rob {
            take(&mut self.p[source].hand, t)
        }
        let winners = std::mem::take(&mut self.accepted);
        for &i in &winners {
            let items = self.patterns(i, t, tsumo);
            let fan = items.iter().map(|x| x.1).sum::<u8>().min(self.options.cap);
            let unit = 1 << fan;
            let kind = if tsumo {
                "自摸"
            } else if self.rob {
                "抢杠胡"
            } else {
                "点炮胡"
            };
            let points = self.pay(i, kind, t, (!tsumo).then_some(source), unit);
            self.p[i].won = true;
            self.wins.push(Win {
                seat: i,
                tile: t,
                tsumo,
                source,
                items,
                fan,
                unit,
                points,
            })
        }
        self.rob = false;
        if !self.options.sichuan || self.wins.len() >= 3 {
            self.finish(if tsumo {
                "自摸"
            } else if winners.len() > 1 {
                "一炮多响"
            } else {
                "胡牌"
            })
        } else {
            if winners.len() == 1 {
                self.turn = winners[0]
            }
            self.next_draw()
        }
    }
}
