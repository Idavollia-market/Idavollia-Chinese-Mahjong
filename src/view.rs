//! 规则动作、席位投影与牌桌点选共用同一合法动作集合。
use super::*;
use plugin_sdk::{CueBuilder, PresentationBuilder};
impl Act {
    fn info(&self) -> (String, String) {
        match self {
            Exchange(_) => ("exchange".into(), "换三张".into()),
            Missing(t) => (format!("missing_{t}"), format!("缺{}", SUIT[*t as usize])),
            Discard(_) => ("discard".into(), "打牌".into()),
            Tsumo => ("tsumo".into(), "自摸".into()),
            Ron => ("ron".into(), "胡牌".into()),
            Pass => ("pass".into(), "过".into()),
            Next => ("next".into(), "下一局".into()),
            Closed(t) => (format!("ankan_{t}"), format!("暗杠 {}", name(*t))),
            Add(t) => (format!("kakan_{t}"), format!("加杠 {}", name(*t))),
            Call(k, v) => (
                format!(
                    "{}_{}",
                    match k.as_str() {
                        "吃" => "chi",
                        "碰" => "pon",
                        _ => "kan",
                    },
                    v.iter().map(T::to_string).collect::<Vec<_>>().join("_")
                ),
                format!("{k} · {}", names(v)),
            ),
        }
    }
    pub(super) fn action(&self) -> GameAction {
        GameAction {
            action_type: self.info().0,
            payload: if let Discard(t) = self {
                json!({"tile":t})
            } else if let Exchange(v) = self {
                json!({"group":names(v)})
            } else {
                Value::Null
            },
            client_req_id: None,
            expected_phase_seq: None,
        }
    }
}
fn allowed(acts: &[Act]) -> Vec<AllowedAction> {
    let mut out = vec![];
    let mut tiles = vec![];
    let mut exchange = vec![];
    for a in acts {
        match a {
            Discard(t) => tiles.push(json!({"const":t,"title":name(*t)})),
            Exchange(v) => exchange.push(names(v)),
            _ => {
                let (action_type, label) = a.info();
                out.push(AllowedAction {
                    action_type,
                    label,
                    payload_schema: json!({"type":"null"}),
                })
            }
        }
    }
    if !tiles.is_empty() {
        out.push(AllowedAction{action_type:"discard".into(),label:"打牌".into(),payload_schema:json!({"type":"object","required":["tile"],"additionalProperties":false,"properties":{"tile":{"title":"出牌","type":"integer","oneOf":tiles}}})})
    }
    if !exchange.is_empty() {
        out.push(AllowedAction{action_type:"exchange".into(),label:"换三张".into(),payload_schema:json!({"type":"object","required":["group"],"additionalProperties":false,"properties":{"group":{"title":"换出三张同花色牌","type":"string","enum":exchange}}})})
    }
    out
}
impl Game {
    fn decode(v: Value) -> Result<Self, AbiError> {
        serde_json::from_value(v).map_err(|_| AbiError::new("state", "牌局状态无效"))
    }
    pub(super) fn legal(&self, id: &str, action: &GameAction) -> Option<Act> {
        if self.seats[self.actor()].actor_id != id {
            return None;
        }
        self.actions().into_iter().find(|a| {
            let x = a.action();
            x.action_type == action.action_type && x.payload == action.payload
        })
    }
    fn summary(&self) -> String {
        format!(
            "第 {}/{} 局 · 余 {} 张 · {}",
            self.serial,
            self.options.length,
            self.wall.len(),
            if self.result.is_empty() {
                &self.note
            } else {
                &self.result
            }
        )
    }
    pub(super) fn fallback(&self) -> Act {
        let a = self.actions();
        if let Some(x) = a
            .iter()
            .find(|x| matches!(x, Tsumo | Ron | Next | Closed(_) | Add(_)))
        {
            return x.clone();
        }
        let p = &self.p[self.actor()];
        let c = count(&p.hand);
        let weight = |t: T| {
            let n = t as usize;
            let mut val = if c[n] > 1 { 14 } else { 0 };
            if n < 27 {
                val += 2;
                for (j, &copies) in c.iter().enumerate().skip(n / 9 * 9).take(9) {
                    if copies > 0 {
                        val += match j.abs_diff(n) {
                            1 => 6,
                            2 => 3,
                            _ => 0,
                        }
                    }
                }
            }
            val
        };
        let size = |s: T| p.hand.iter().filter(|&&t| t / 9 == s).count() as i32;
        if !self.queue.is_empty() {
            for x in &a {
                if let Call(k, v) = x
                    && (k == "明杠" || k == "碰" && weight(v[0]) <= 16)
                {
                    return x.clone();
                }
            }
            return Pass;
        }
        a.into_iter()
            .min_by_key(|x| match x {
                Missing(s) => size(*s),
                Exchange(v) => size(v[0] / 9) * 12 + v.iter().copied().map(weight).sum::<i32>(),
                Discard(t) => {
                    // 同时考虑听口宽度和连接度，避免托管打散已经听牌的手牌。
                    let mut h = p.hand.clone();
                    take(&mut h, *t);
                    weight(*t) - 40 * p.waits(&h, self.end()).len() as i32
                }
                _ => 1000,
            })
            .unwrap()
    }
    pub(super) fn view(self, viewer: ViewerContext) -> ProjectedView {
        let me = self
            .seats
            .iter()
            .position(|s| s.actor_id == viewer.viewer_id && viewer.access == ViewerAccess::Player);
        let acts = if me == Some(self.actor()) {
            self.actions()
        } else {
            vec![]
        };
        let mut rows = vec![];
        for (i, p) in self.p.iter().enumerate() {
            let open = p.won && !self.result.is_empty();
            rows.push(json!({
                "wind": self.seat_name(i), "points": self.points[i], "delta": self.delta[i],
                "river": p.river, "called": p.called, "sets": p.sets, "count": p.hand.len(),
                "shown": open.then_some(&p.hand), "won": p.won,
                "missing": p.missing.filter(|_| self.setup >= 8)
            }));
        }
        let private = if let Some(i) = me {
            let p = &self.p[i];
            let draw = if i == self.turn { self.draw } else { None };
            let mut h = p.hand.clone();
            if draw.is_some() {
                h.pop();
            }
            h.sort_unstable();
            h.extend(draw);
            let mut hints = BTreeMap::new();
            for a in &acts {
                if let Discard(t) = a {
                    let mut v = h.clone();
                    take(&mut v, *t);
                    let waits = p.waits(&v, self.end());
                    if !waits.is_empty() {
                        hints.insert(*t, waits);
                    }
                }
            }
            let wait = if self.setup == 8 {
                p.waits(&h, self.end())
            } else {
                vec![]
            };
            json!({
                "seat": i, "hand": h, "draw": draw, "wait": wait, "after_discard": hints,
                "sent": p.sent, "received": p.received, "missing": p.missing
            })
        } else {
            Value::Null
        };
        let phase = self.phase();
        ProjectedView {
            public_state: json!({
                "summary": self.summary(), "players": rows, "offered": self.last, "seats": 4,
                "options": self.options, "hand_no": self.serial, "remaining": self.wall.len(),
                "turn": self.turn, "note": self.note, "result": self.result, "wins": self.wins,
                "ledger": self.ledger, "direction": self.direction
            }),
            private_state: private,
            room_id: self.room,
            viewer_id: viewer.viewer_id,
            phase: phase.name,
            phase_seq: 0,
            round_num: self.serial,
            floor_mode: FloorMode::Sequential,
            active_speaker_id: phase.active_speaker_id,
            players: self.seats,
            allowed_actions: allowed(&acts),
            ui_directives: vec![layout(
                column([
                    item(StageComponent::SandboxPanel).height(vh(90)),
                    row([
                        item(StageComponent::NamedSandboxPanel {
                            panel_id: "ledger".into(),
                        })
                        .width(fr(1))
                        .min_width(300),
                        item(StageComponent::NamedSandboxPanel {
                            panel_id: "standings".into(),
                        })
                        .width(fr(1))
                        .min_width(300),
                        item(StageComponent::NamedSandboxPanel {
                            panel_id: "rules".into(),
                        })
                        .width(fr(1))
                        .min_width(300),
                    ])
                    .key("off_table")
                    .gap(GapToken::Md)
                    .collapse(Collapse::Wrap),
                ])
                .gap(GapToken::Md),
            )],
        }
    }
}
impl AtpPlugin for Mahjong {
    fn init_game(
        &self,
        input: InitGameInput,
        rng: &mut impl PluginRng,
    ) -> Result<InitGameOutput, AbiError> {
        let mut seats: Vec<_> = input
            .players
            .into_iter()
            .filter(|p| p.player_type != PlayerType::Gm)
            .map(|p| PlayerSeatView {
                actor_id: p.id,
                display_name: p.display_name,
                seat_no: p.seat_no,
            })
            .collect();
        seats.sort_by_key(|p| p.seat_no);
        let n = seats.len();
        if n != 4
            || seats.iter().enumerate().any(|(i, s)| {
                s.actor_id.is_empty() || seats[..i].iter().any(|other| other.actor_id == s.actor_id)
            })
            || seats[0].seat_no == 0
            || seats.windows(2).any(|s| s[0].seat_no == s[1].seat_no)
        {
            return Err(AbiError::new("players", "需要四个独立席位"));
        }
        let identities = seats
            .iter()
            .map(|s| {
                (
                    s.actor_id.clone(),
                    PlayerIdentity {
                        role_id: None,
                        team_id: None,
                    },
                )
            })
            .collect();
        let options = Options::read(&input.config)?;
        let mut g = Game {
            options,
            room: input.room_id,
            seats,
            ..Default::default()
        };
        g.deal(rng);
        Ok(InitGameOutput {
            state: PluginState {
                phase: g.phase(),
                identities,
                data: json!(g),
            },
            events: vec![],
        })
    }
    fn project_view(&self, input: ProjectViewInput) -> Result<ProjectedView, AbiError> {
        Ok(Game::decode(input.state.data)?.view(input.viewer))
    }
    fn validate_action(&self, x: ValidateActionInput) -> Result<ValidationResult, AbiError> {
        Ok(
            if Game::decode(x.state)?
                .legal(&x.actor_id, &x.action)
                .is_some()
            {
                ValidationResult::Valid
            } else {
                ValidationResult::Invalid {
                    code: "illegal".into(),
                    message: "请按当前席位和牌形选择动作".into(),
                    hint: None,
                }
            },
        )
    }
    fn apply_action(
        &self,
        x: ApplyActionInput,
        rng: &mut impl PluginRng,
    ) -> Result<ApplyActionOutput, AbiError> {
        let mut state = x.state;
        let mut g = Game::decode(state.data)?;
        let a = g
            .legal(&x.actor_id, &x.action)
            .ok_or_else(|| AbiError::new("illegal", "无效操作"))?;
        // 增量只带公开舍牌、公开宣言与摸牌席位，禁止序列化手牌索引或牌山内容。
        let seat = g.actor();
        let river_index = g.p[seat].river.len();
        let discard = match a {
            Discard(t) => Some(t),
            _ => None,
        };
        let mut announcement = match &a {
            Call(k, _) => k,
            Closed(_) => "暗杠",
            Add(_) => "加杠",
            Next => "开局",
            _ => "",
        }
        .to_owned();
        let prev = g.wins.len();
        let old_wall = g.wall.len();
        let silent = matches!(a, Pass | Ron | Exchange(_) | Missing(_));
        g.play(a, rng);
        if g.wins.len() > prev {
            announcement = g.wins[prev..]
                .iter()
                .map(|w| {
                    format!(
                        "{}家{}",
                        g.seat_name(w.seat),
                        if w.tsumo { "自摸" } else { "胡牌" }
                    )
                })
                .collect::<Vec<_>>()
                .join(" · ");
        } else if !g.result.is_empty() {
            announcement = "流局".into()
        }
        let phase = g.phase();
        let reenter_phase = phase.name == state.phase.name;
        state.phase = phase;
        let drew = g.draw.is_some() && g.wall.len() < old_wall && g.result.is_empty();
        let events = if silent && g.result.is_empty() && !drew && announcement.is_empty() {
            vec![]
        } else {
            vec![NewEvent {
                event_type: "mahjong".into(),
                actor_id: (!silent).then_some(x.actor_id),
                payload: json!({"summary":g.summary(), "announcement":announcement,
                    "discard":discard, "slot":discard.map(|_|format!("river-{seat}-{river_index}")),
                    "draw_seat":drew.then_some(&g.seats[g.turn].actor_id),
                    "settle":!g.result.is_empty()}),
                visibility: VisibilityScope::Public,
            }]
        };
        state.data = json!(g);
        Ok(ApplyActionOutput {
            state,
            events,
            reenter_phase,
        })
    }
    fn project_presentation(
        &self,
        input: ProjectPresentationInput,
    ) -> Result<Option<Presentation>, AbiError> {
        let Some(event) = input.step_events.iter().find(|e| e.event_type == "mahjong") else {
            return Ok(None);
        };
        let data = &event.payload;
        let mut batch = PresentationBuilder::new(event.seq.to_string());
        if let (Some(t), Some(id), Some(actor)) = (
            data["discard"].as_u64(),
            data["slot"].as_str(),
            &event.actor_id,
        ) {
            batch.push(
                CueBuilder::new(MotionKind::Move)
                    .from(BoardAnchor::seat(actor))
                    .to(BoardAnchor::instance(id))
                    .subject(MotionSubject::asset(format!("t{t}"), None))
                    .face(CardFace::Up)
                    .hold_ms(250),
            );
        }
        if let Some(label) = data["announcement"].as_str().filter(|s| !s.is_empty()) {
            let ms = if label == "开局" || label.contains("胡牌") || label.contains("自摸") {
                1100
            } else {
                450
            };
            batch.push(CueBuilder::new(MotionKind::Badge).title(label).hold_ms(ms));
        }
        if let Some(actor) = data["draw_seat"].as_str() {
            batch.push(
                CueBuilder::new(MotionKind::Draw)
                    .from(BoardAnchor::pile("wall"))
                    .to(BoardAnchor::seat(actor))
                    .subject(MotionSubject::asset("back", None))
                    .face(CardFace::Down)
                    .hold_ms(200),
            );
        }
        if data["settle"] == true {
            batch.push(
                CueBuilder::new(MotionKind::Count)
                    .to(BoardAnchor::custom("points"))
                    .hold_ms(1000),
            );
        }
        Ok(batch.build())
    }
    fn check_victory(&self, x: CheckVictoryInput) -> Result<Option<VictoryResult>, AbiError> {
        let g = Game::decode(x.state)?;
        let high = *g.points.iter().max().unwrap();
        let leaders: Vec<_> = g
            .seats
            .iter()
            .enumerate()
            .filter(|(i, _)| g.points[*i] == high)
            .map(|(_, s)| s)
            .collect();
        Ok(g.done.then(|| VictoryResult {
            winning_teams: vec![],
            winner_ids: leaders.iter().map(|s| s.actor_id.clone()).collect(),
            reason: "highest_score".into(),
            summary: format!(
                "{} · {} 以 {} 分居首",
                g.result,
                leaders
                    .iter()
                    .map(|s| s.display_name.as_str())
                    .collect::<Vec<_>>()
                    .join("、"),
                high
            ),
        }))
    }
    fn get_fallback_action(&self, x: FallbackActionInput) -> Result<Option<GameAction>, AbiError> {
        let g = Game::decode(x.state.data)?;
        Ok((!g.done && g.seats[g.actor()].actor_id == x.actor_id).then(|| g.fallback().action()))
    }
}
