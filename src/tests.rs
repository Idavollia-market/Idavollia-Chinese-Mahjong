//! 开局、响应优先级、计分、信息隔离及连续对局回归测试。
use super::*;
struct R(u64);
impl PluginRng for R {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1);
        self.0
    }
}
fn game(sc: bool) -> Game {
    Game {
        options: Options {
            sichuan: sc,
            ..Options::read(&json!({})).unwrap()
        },
        serial: 1,
        setup: 8,
        seats: (1..=4)
            .map(|n| PlayerSeatView {
                actor_id: format!("p{n}"),
                seat_no: n,
                display_name: format!("玩家{n}"),
            })
            .collect(),
        wall: vec![7, 8, 12],
        ..Default::default()
    }
}
fn view(g: &Game, access: ViewerAccess) -> ProjectedView {
    let copy: Game = serde_json::from_value(json!(g)).unwrap();
    copy.view(ViewerContext {
        viewer_id: "p1".into(),
        access,
        role_id: None,
        team_id: None,
    })
}
fn ready() -> Vec<T> {
    vec![0, 1, 2, 3, 4, 5, 9, 10, 11, 12, 13, 16, 16]
}
fn step(g: &mut Game, a: Act) {
    assert!(g.actions().contains(&a), "动作 {:?} 不可用", a);
    g.play(a, &mut R(3))
}
#[test]
fn settings() {
    assert!(Options::read(&json!({"length":"bad"})).is_err());
    assert!(Options::read(&json!({"multi_ron":"false"})).is_err());
    assert!(Options::read(&json!({"mode":"unknown"})).is_err());
    let a =
        Options::read(&json!({"mode":"sichuan","length":"sixteen","cap":"four","multi_ron":false}))
            .unwrap();
    assert!(a.sichuan && !a.multi_ron);
    assert_eq!((a.length, a.cap), (16, 4));
}
#[test]
fn exchange_and_private_missing() {
    let mut g = game(true);
    g.serial = 0;
    g.deal(&mut R(5));
    assert_eq!(g.actor(), 0);
    assert_eq!(g.wall.len(), 56);
    assert!(g.legal("p1", &Exchange([0, 9, 18]).action()).is_none());
    for _ in 0..4 {
        let a = g.fallback();
        step(&mut g, a)
    }
    for i in 0..4 {
        assert_eq!(g.p[i].sent, g.p[(i + g.direction) % 4].received)
    }
    let suit = g.p[0].hand[0] / 9;
    step(&mut g, Missing(suit));
    let v = view(&g, ViewerAccess::Spectator);
    assert!(v.private_state.is_null() && v.allowed_actions.is_empty());
    assert!(v.public_state["players"][0]["missing"].is_null());
    assert!(!v.public_state.to_string().contains("received"));
    assert_eq!(
        view(&g, ViewerAccess::Player).private_state["missing"],
        suit
    );
    for _ in 0..3 {
        step(&mut g, Missing(1))
    }
    assert_eq!(
        view(&g, ViewerAccess::Spectator).public_state["players"][0]["missing"],
        suit
    );
    assert!(
        g.actions()
            .iter()
            .all(|a| matches!(a,Discard(t) if t/9==suit))
    );
}
#[test]
fn plain_and_multiple() {
    for multi in [false, true] {
        let mut g = game(false);
        g.options.multi_ron = multi;
        g.p[1].hand = ready();
        g.p[2].hand = ready();
        g.ask(14, false);
        step(&mut g, Ron);
        if multi {
            assert!(!g.done);
            step(&mut g, Ron);
            assert_eq!(g.points, [-2, 1, 1, 0])
        } else {
            assert_eq!(g.points, [-1, 1, 0, 0])
        }
        assert!(g.done);
        assert_eq!(g.wins[0].fan, 0)
    }
}
#[test]
fn calls_and_last_tile() {
    for sc in [false, true] {
        let mut g = game(sc);
        g.p[1].hand = vec![12, 13, 19, 20, 21, 22, 23, 26, 1, 1, 2, 2, 6];
        g.p[2].hand = vec![14, 14, 0, 1, 3, 4, 6, 7, 16, 17, 18, 19, 20];
        g.p[3].hand = ready();
        g.p[0].river.push(14);
        g.ask(14, false);
        assert_eq!(g.actor(), 3);
        step(&mut g, Pass);
        assert_eq!(g.actor(), 2);
        step(&mut g, Pass);
        if sc {
            assert!(g.queue.is_empty());
            assert!(g.draw.is_some())
        } else {
            step(&mut g, Call("吃".into(), vec![12, 13]));
            assert_eq!(g.p[0].called, [1]);
            assert_eq!(g.p[1].hand.len(), 11);
            assert!(g.draw.is_none())
        }
    }
    let mut g = game(false);
    g.wall.clear();
    g.p[1].hand = ready();
    g.ask(14, false);
    step(&mut g, Pass);
    assert!(g.done);
}
#[test]
fn blood_battle_continues_and_excludes_winners() {
    let mut g = game(true);
    g.p[1].hand = ready();
    g.p[2].hand = ready();
    g.ask(14, false);
    step(&mut g, Ron);
    step(&mut g, Ron);
    assert_eq!(g.turn, 3);
    assert!(!g.done);
    assert!(view(&g, ViewerAccess::Spectator).public_state["players"][1]["shown"].is_null());
    g.p[3].hand = ready();
    g.p[3].hand.push(14);
    g.draw = Some(14);
    step(&mut g, Tsumo);
    assert_eq!(g.points, [-3, 1, 1, 1]);
    assert!(g.done);
}
#[test]
fn kongs_and_rob() {
    for rob in [false, true] {
        let mut g = game(true);
        g.p[1].hand = ready();
        g.p[0].sets.push(Set {
            kind: "碰".into(),
            tiles: vec![14; 3],
            from: 2,
            taken: 14,
        });
        g.draw = Some(14);
        g.p[0].hand = vec![0, 0, 1, 2, 2, 3, 4, 5, 6, 7, 14];
        step(&mut g, Add(14));
        assert!(g.ledger.is_empty());
        if rob {
            step(&mut g, Ron);
            assert_eq!(g.points, [-2, 2, 0, 0]);
            assert_eq!(g.p[0].sets[0].kind, "碰")
        } else {
            step(&mut g, Pass);
            assert_eq!(g.points, [3, -1, -1, -1]);
            assert_eq!(g.draw, Some(7));
            assert_eq!(g.p[0].sets[0].kind, "加杠")
        }
    }
    let mut g = game(true);
    g.p[0].hand = vec![0, 0, 0, 0, 2, 3, 4, 5, 6, 7, 8, 8, 9, 11];
    g.draw = Some(11);
    g.wall = vec![10];
    step(&mut g, Closed(0));
    assert_eq!(g.points, [6, -2, -2, -2]);
    step(&mut g, Discard(10));
    assert!(g.done);
    assert_eq!(g.points, [6, -2, -2, -2]);
    let mut g = game(false);
    g.p[1].hand = vec![2, 2, 2, 3, 4, 5, 7, 8, 8, 9, 11, 12, 18];
    g.p[0].river.push(2);
    g.ask(2, false);
    step(&mut g, Call("明杠".into(), vec![2; 3]));
    assert_eq!(g.points, [-2, 2, 0, 0]);
}
#[test]
fn fan_and_waits() {
    let mut g = game(false);
    g.p[0].hand = vec![0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4];
    g.draw = Some(4);
    g.supplement = true;
    step(&mut g, Tsumo);
    assert_eq!(g.points, [24, -8, -8, -8]);
    assert_eq!(g.wins[0].items.len(), 3);
    let mut p = Seat::default();
    let h = ORPHANS.map(|i| i as T);
    assert_eq!(p.waits(&h, 34), h);
    assert!(p.waits(&ready(), 27).contains(&14));
    p.missing = Some(1);
    assert!(p.waits(&ready(), 27).is_empty());
    assert!(matches!(
        shape(count(&[0, 0, 0, 0, 1, 1, 3, 3, 5, 5, 6, 6, 8, 8]), true),
        Some(Shape::Pairs)
    ));
}
#[test]
fn long_match() {
    for sc in [false, true] {
        let mut g = game(sc);
        let mut r = R(52);
        g.serial = 0;
        g.options.length = 16;
        g.deal(&mut r);
        for _ in 0..4000 {
            assert_eq!(g.points.iter().sum::<i32>(), 0);
            assert_eq!(g.delta.iter().sum::<i32>(), 0);
            if g.done {
                break;
            }
            let a = g.fallback();
            assert!(g.actions().contains(&a));
            if g.setup == 8 && g.result.is_empty() {
                assert!(!g.p[g.actor()].won)
            }
            g.play(a, &mut r);
            if g.result.is_empty()
                && !g
                    .wins
                    .iter()
                    .any(|w| w.items.iter().any(|(k, _)| k == "抢杠胡"))
            {
                let mut tiles = g.wall.clone();
                for p in &g.p {
                    tiles.extend(&p.hand);
                    for m in &p.sets {
                        tiles.extend(&m.tiles)
                    }
                    for (k, &t) in p.river.iter().enumerate() {
                        if !p.called.contains(&(k + 1)) {
                            tiles.push(t)
                        }
                    }
                }
                assert!(count(&tiles)[..g.end() as usize].iter().all(|x| *x == 4));
            }
        }
        assert_eq!(g.serial, 16);
        assert!(g.done);
    }
}

#[test]
fn schema_1_3_layout_and_presentation() {
    let expected = json!([{
        "component": "layout",
        "root": {
            "kind": "column",
            "gap": "md",
            "children": [
                { "kind": "item", "height": { "vh": 90 }, "content": { "component": "sandbox_panel" } },
                {
                    "kind": "row",
                    "key": "off_table",
                    "gap": "md",
                    "collapse": "wrap",
                    "children": [
                        { "kind": "item", "width": { "fr": 1 }, "min_width": 300, "content": { "component": "sandbox_panel", "panel_id": "ledger" } },
                        { "kind": "item", "width": { "fr": 1 }, "min_width": 300, "content": { "component": "sandbox_panel", "panel_id": "standings" } },
                        { "kind": "item", "width": { "fr": 1 }, "min_width": 300, "content": { "component": "sandbox_panel", "panel_id": "rules" } }
                    ]
                }
            ]
        }
    }]);
    for sc in [false, true] {
        let mut g = game(sc);
        g.serial = 0;
        g.deal(&mut R(77));
        for access in [
            ViewerAccess::Player,
            ViewerAccess::Spectator,
            ViewerAccess::GameMaster,
            ViewerAccess::AuthorizedReplay,
        ] {
            let v = view(&g, access);
            assert_eq!(json!(v.ui_directives), expected);
            if access != ViewerAccess::Player {
                assert!(v.private_state.is_null() && v.allowed_actions.is_empty());
            }
        }
        g.finish("测试终局");
        let end_v = view(&g, ViewerAccess::Spectator);
        assert_eq!(json!(end_v.ui_directives), expected);
    }
    let state = PluginState {
        phase: game(false).phase(),
        data: json!(game(false)),
        identities: Default::default(),
    };
    let pres = Mahjong
        .project_presentation(ProjectPresentationInput {
            state,
            viewer: ViewerContext {
                viewer_id: "p1".into(),
                access: ViewerAccess::Player,
                role_id: None,
                team_id: None,
            },
            step_events: vec![GameEvent {
                seq: 9,
                event_type: "mahjong".into(),
                actor_id: Some("p1".into()),
                visibility: VisibilityScope::Public,
                payload: json!({
                    "discard": 5,
                    "slot": "river-0-0",
                    "announcement": "",
                    "draw_seat": "p2",
                    "settle": false
                }),
                created_at_ms: 0,
            }],
        })
        .unwrap()
        .expect("应生成摸打演出");
    assert_eq!(pres.batch_id, "9");
    assert_eq!(pres.cues.len(), 2);
}
