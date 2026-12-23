//! 在隔离目录用原生插件管理器安装归档，由沙盒回送首个真人席位动作，验证观战与离线跳转。
use engine_core::{
    ActionOutcome, EventStore, LocalHumanAdapter, ObservationPerspective, PlayerType, PluginState,
    ReplayArchive, RoomActor, RoomConfig, RoomPlayer, SpectatorAccess,
};
use plugin_runtime::{PluginManager, WasmPluginRuntime};
use protocol::{GameAction, ServerFrame};
use std::{fs, process::Command, sync::Arc};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis();
    let qa = std::path::Path::new("target/qa").join(format!("native-{nonce}"));
    fs::create_dir_all(&qa)?;
    let mut manager = PluginManager::open_in_memory(qa.join("plugins"))?;
    let archive = std::env::args().nth(1).expect("请指定待验收的 .atp 文件");
    let plugin = manager.install_validated_file(&archive)?;
    assert!(plugin.enabled);
    assert!(plugin.manifest.capabilities.guest_install_required);
    let files = plugin.sandbox_files()?;
    for path in [
        "index.html",
        "ledger.html",
        "standings.html",
        "rules.html",
        "panel.css",
        "panel.js",
        "actions.js",
        "draft.js",
        "table.css",
        "motion.js",
        "table.js",
        "mat.webp",
        "room.webp",
        "crest.svg",
    ] {
        assert!(files.contains_key(&format!("ui_bundle/{path}")));
    }
    for t in 0..34 {
        assert!(files.contains_key(&format!("ui_bundle/tiles/{t}.webp")));
    }
    println!(
        "原生安装 {}@{} {}",
        plugin.plugin_id, plugin.version, plugin.content_sha256
    );
    let db = qa.join("room.db");
    let store = EventStore::open(&db)?;
    let rules = WasmPluginRuntime::load_from_dir(&plugin.install_path)?;
    let players = (0..4)
        .map(|i| RoomPlayer {
            id: format!("p{i}"),
            seat_no: i + 1,
            player_type: if i == 1 {
                PlayerType::RemoteHuman
            } else {
                PlayerType::LocalHuman
            },
            display_name: format!("测试席{}", i + 1),
            peer_id: None,
            agent_profile: None,
        })
        .collect();
    let sc = std::env::args().nth(2).as_deref() == Some("sichuan");
    let mut config = plugin.game_config()?;
    if sc {
        config["mode"] = serde_json::json!("sichuan");
    }
    let room = RoomActor::spawn(
        RoomConfig {
            id: "mj-qa".into(),
            play_mode: "solo".into(),
            config,
            rng_seed: 2602,
            players,
            command_capacity: 32,
        },
        WasmPluginRuntime::load_from_dir(&plugin.install_path)?,
        EventStore::open(&db)?,
    )?;
    let mut clients = Vec::new();
    for id in ["p0", "p1", "p2", "p3", "spectator"] {
        let (adapter, rx) = LocalHumanAdapter::channel(id, 64)?;
        let sender = adapter.actions(&room);
        if id == "spectator" {
            room.register_spectator(adapter, SpectatorAccess::Public)
                .await?;
        } else {
            room.register_adapter_with_history(adapter).await?;
        }
        clients.push((id, sender, rx));
    }
    let mut first = 0;
    let mut steps = 0;
    let mut opening = None;
    loop {
        let snap = store.latest_snapshot("mj-qa")?.unwrap();
        let state: PluginState = serde_json::from_value(snap.state["state"].clone())?;
        let mut common = None;
        for (id, _, rx) in &mut clients {
            let mut latest = None;
            while let Ok(frame) = rx.try_recv() {
                if let ServerFrame::ViewSync {
                    data, presentation, ..
                } = frame
                {
                    latest = Some(data);
                    if steps == if sc { 9 } else { 1 } {
                        assert!(presentation.is_some());
                    }
                }
            }
            let v = latest.expect("缺少新投影");
            assert_eq!(
                serde_json::to_value(&v.ui_directives)?,
                serde_json::json!([{
                    "component": "layout",
                    "root": {
                        "kind": "column",
                        "gap": "md",
                        "children": [
                            {"kind": "item", "height": {"vh": 90}, "content": {"component": "sandbox_panel"}},
                            {
                                "kind": "row",
                                "key": "off_table",
                                "gap": "md",
                                "collapse": "wrap",
                                "children": [
                                    {"kind": "item", "width": {"fr": 1}, "min_width": 300, "content": {"component": "sandbox_panel", "panel_id": "ledger"}},
                                    {"kind": "item", "width": {"fr": 1}, "min_width": 300, "content": {"component": "sandbox_panel", "panel_id": "standings"}},
                                    {"kind": "item", "width": {"fr": 1}, "min_width": 300, "content": {"component": "sandbox_panel", "panel_id": "rules"}}
                                ]
                            }
                        ]
                    }
                }])
            );
            if steps == 0 && *id == "p0" {
                opening = Some(v.clone());
            }
            if *id == "spectator" {
                assert!(v.private_state.is_null() && v.allowed_actions.is_empty());
            } else {
                assert!(v.private_state["hand"].is_array());
            }
            if let Some(p) = &common {
                assert_eq!(p, &v.public_state);
            } else {
                common = Some(v.public_state);
            }
        }
        if steps == if sc { 9 } else { 1 } {
            first = snap.seq;
        }
        if !snap.state["victory"].is_null() {
            break;
        }
        let actor = state.phase.active_speaker_id.as_ref().unwrap();
        let mut action: GameAction = if steps == 0 {
            let file = qa.join("opening.json");
            fs::write(&file, serde_json::to_vec(&opening)?)?;
            let status = Command::new("node")
                .arg("src/panel-test.cjs")
                .env("NATIVE_VIEW", &file)
                .env("ATP_ROOT", &plugin.install_path)
                .status()?;
            assert!(status.success());
            serde_json::from_slice(&fs::read(file.with_extension("action"))?)?
        } else {
            rules.get_fallback_action(&state, actor).unwrap()
        };
        let phase = snap.state["phase_seq"].as_u64().unwrap();
        if steps == 0 {
            assert_eq!(action.expected_phase_seq, Some(phase));
        }
        action.client_req_id = Some(format!("mj-{steps}"));
        action.expected_phase_seq = Some(phase);
        let sender = &clients.iter().find(|c| c.0 == actor).unwrap().1;
        let outcome = sender.submit(action).await?;
        assert!(
            matches!(outcome, ActionOutcome::Accepted { .. }),
            "{outcome:?}"
        );
        steps += 1;
        assert!(steps < 200);
    }
    room.shutdown().await?;
    let file = qa.join("room.atreplay");
    store.export_replay("mj-qa", &file)?;
    let archive = Arc::new(ReplayArchive::load_from_path(file)?);
    let full = archive.verify(&rules)?;
    let timeline = archive.timeline(&rules)?;
    for at in [full.seq, 0, first] {
        let side = ObservationPerspective::Seat("p0".into());
        let (seat, _, jump) = timeline.project_frame_at_seq(&rules, at, &side, false)?;
        assert!(jump.is_none() && seat.allowed_actions.is_empty());
        let (god, _, anim) =
            timeline.project_frame_at_seq(&rules, at, &ObservationPerspective::God, true)?;
        assert!(god.private_state.is_null() && god.allowed_actions.is_empty());
        for view in [&god, &seat] {
            assert_eq!(
                serde_json::to_value(&view.ui_directives)?,
                serde_json::json!([{
                    "component": "layout",
                    "root": {
                        "kind": "column",
                        "gap": "md",
                        "children": [
                            {"kind": "item", "height": {"vh": 90}, "content": {"component": "sandbox_panel"}},
                            {
                                "kind": "row",
                                "key": "off_table",
                                "gap": "md",
                                "collapse": "wrap",
                                "children": [
                                    {"kind": "item", "width": {"fr": 1}, "min_width": 300, "content": {"component": "sandbox_panel", "panel_id": "ledger"}},
                                    {"kind": "item", "width": {"fr": 1}, "min_width": 300, "content": {"component": "sandbox_panel", "panel_id": "standings"}},
                                    {"kind": "item", "width": {"fr": 1}, "min_width": 300, "content": {"component": "sandbox_panel", "panel_id": "rules"}}
                                ]
                            }
                        ]
                    }
                }])
            );
        }
        assert_eq!(god.public_state, seat.public_state);
        if at == first {
            assert!(anim.is_some());
            assert_eq!(seat.private_state["hand"].as_array().unwrap().len(), 13);
            assert_eq!(
                seat.public_state["players"][0]["river"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
        }
    }
    println!(
        "真实房间通过 {steps} 步，已核对逐席视图、观战及复盘，目录 {}",
        qa.display()
    );
    Ok(())
}
