# 中国麻将 · 竹影茶楼

AI Tabletop Engine 的四人麻将插件，支持本地单人、联机和全 AI 对局。开房时可选大众麻将或四川血战到底。

![大众麻将开局](src/screenshots/initial.png)

## 两种玩法

| 房规 | 大众麻将 | 四川血战到底 |
| --- | --- | --- |
| 用牌 | 136 张，万筒条和风箭牌 | 108 张，只用万筒条 |
| 开局 | 庄家先摸后打 | 同花色换三张，随机统一换牌方向，再定缺 |
| 行动 | 只吃上家，可碰杠 | 不能吃，必须先打完缺门牌 |
| 本局结束 | 有人胡牌或牌墙摸尽 | 胡家退出收付，三家胡牌或牌墙摸尽 |

默认一炮多响，平胡 1 分，每番翻倍，3 番封顶。点炮者独付，自摸由其余在场玩家各付一份。杠分另计，流局保留杠分，四川场不另查罚。房主可选 1、4、8 或 16 局，封顶可选 3、4 或 6 番。

| 四川场换三张 | 三家胡牌结算 |
| --- | --- |
| ![换三张](src/screenshots/exchange.png) | ![结算](src/screenshots/sichuan-result.png) |

## 上桌

在客户端「设置 → 插件」导入打包好的 `.atp` 文件，从游戏库选择「中国麻将」创建房间。联机时各席需安装相同版本，客户端需支持沙盒面板。

点选手牌后在底部浮条确认。换牌时选择三张同花色牌，点已选的牌可取消选择。点击牌桌工具栏的书本查看本局规则。结算时可在「本局流水」查看胡牌和杠分明细。

## 构建与测试

使用 Rust 1.100.1 或更高版本及 ATP CLI。在仓库根目录执行以下 PowerShell 命令。仓库包含插件 SDK 和预编译的 `plugin.wasm`，只需打包时可从 `atp validate .` 开始。

```powershell
rustup target add wasm32-unknown-unknown
cargo test --locked
cargo build --locked --target wasm32-unknown-unknown --release
Copy-Item target/wasm32-unknown-unknown/release/atp_chinese_mahjong.wasm plugin.wasm -Force
atp validate .
atp sim . --players 4 --games 10 --seed 1 --max-turns 350
atp pack . -o dist
atp validate dist/chinese_mahjong-0.2.3.atp
```

面板测试入口为 `node src/panel-test.cjs`，需安装 Playwright 和 Chromium。默认模拟触屏，检查竖屏选牌、改选和提交时牌桌节点是否保留。设置环境变量 `PANEL_TOUCH=0` 可验证鼠标操作和桌面透视布局。原生房间测试位于 `src/native-test`，依赖本地 AI Tabletop Engine 源码，具体路径见该目录的 Cargo.toml。

牌图来自 [lietxia / mahjong_graphic](https://github.com/lietxia/mahjong_graphic)，授权说明见 [NOTICE.txt](NOTICE.txt)。
