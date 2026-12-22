# esp32canteen / 01

基于 **ESP32-S3-DevKitC-1** 的食堂终端项目：通过 TTL 串口扫码枪读取就餐码并上报服务端、定时发送心跳；同时通过板载按键控制串口音频模块的播放、暂停和切歌，用板载 RGB LED 和语音提示反馈扫码结果；支持手机网页配网并配置服务端地址与终端 key。

## 功能

- 上电 RGB 自检：红 → 绿 → 蓝 → 白，各 200 ms，之后由状态灯接管
- WiFi 配网：无凭证时开启开放热点 `ESP32-Config`，手机连接后访问 `http://192.168.4.1` 配置 WiFi（支持强制门户自动弹出、扫描周边 WiFi），同时填写服务端地址和终端 key
- 连接成功后保存凭证和终端配置到 NVS 并关闭配网热点；重启后自动连接路由器，掉线按 2 s → 4 s → 8 s → 15 s 退避自动重连
- 弱信号优化：关闭 WiFi 省电、最大发射功率 20 dBm、20MHz 带宽、全信道扫描按信号选择最强 AP；启动连接超时 25 秒，进入配网热点后仍会后台重试已保存 WiFi，连上自动恢复；联网后每 60 秒记录 RSSI，断线记录原因和 RSSI
- 扫码上报：读取 `pmt_...` 就餐码后调用 `POST /api/v1/terminal/scan`，按 HTTP 状态和业务 `status`（`SUCCESS` / `FAILED` / `PENDING`）处理结果；`PENDING` 时立即查询并在等待确认期间约每 400 ms 复查待确认请求直到拿到最终结果
- 心跳：联网后立即发送一次，此后每 10 秒调用 `POST /api/v1/terminal/heartbeat`，上报扫码枪和语音模块状态，并从响应 `meal_periods` 同步后台最新餐次时段；HTTP/TLS 使用长连接复用，避免每次心跳重新握手
- 就餐时段判断：联网后通过 SNTP 校时（UTC+8），每次心跳同步后台“餐次配置”中的最新时段与暂停状态（修改后最多约 10 秒生效）；尚未同步时使用固件默认早餐 06:00–09:00、午餐 11:00–14:00、晚餐 17:00–20:00；不在启用时段内或全部暂停时扫码本地拦截，不上报服务端，屏幕显示「未到就餐时间」并播放对应语音
- 结果反馈：成功绿灯、失败红灯、待确认黄灯慢闪、结果未确认红灯快闪、未到就餐时间黄灯常亮；可选语音播报（曲目号由 Kconfig 配置，默认 2/4/1/3/5，设为 0 可不播报）
- 重新配网：运行中用扫码枪扫管理码 `wifi_reset`（或长按 **BOOT** 键 3 秒），清除配网信息并重启，重新进入配网模式（不清除终端配置）
- RGB 状态指示：配网中蓝色慢闪、连接中黄色、连接成功绿色、掉线橙色慢闪、错误红色快闪
- GPIO4 按键控制：
  - **短按**：播放 / 暂停切换
  - **长按 0.8 秒**：下一首
- GPIO5 音量按键：
  - **短按**：音量减 1 级
  - **长按 0.8 秒**：音量加 1 级；按住不放时每 200 ms 继续加 1 级
- 通过 UART0 与串口音频模块通信（115200 8N1），按模块协议组帧并校验
- 通过 UART1 接收扫码枪数据（115200 8N1），按行结束符或 100 ms 空闲分帧
- 周期性查询播放器状态（每 2 秒），自动同步停止/播放/暂停状态
- I2C OLED 常规页面：显示 WiFi 连接状态与信号格、扫码枪通信状态、音频模块通信状态；扫码后整屏显示服务端返回结果（金额、员工、餐次、流水号、提示信息），5 秒后回到常规页面
- 日志输出到 USB Serial/JTAG，不占用协议串口和扫码串口

## 硬件连接

| 功能 | ESP32-S3 引脚 | 说明 |
| --- | --- | --- |
| 板载 RGB LED | GPIO48 | DevKitC-1 **v1.0**；v1.1 为 GPIO38 |
| 播放按键 | GPIO4 | 内部上拉，低电平按下，另一端接 GND |
| 音量按键 | GPIO5 | 内部上拉，低电平按下，另一端接 GND |
| BOOT 按键 | GPIO0 | 板载 BOOT，低电平按下；运行中长按 3 秒清除配网信息（封装后可用扫码管理码 `wifi_reset` 代替） |
| 扫码枪 TX → ESP32 RX | GPIO18 | UART1 RX，115200 8N1 |
| ESP32 TX → 模块 RX | GPIO43 | UART0 TX |
| ESP32 RX ← 模块 TX | GPIO44 | UART0 RX |
| OLED SDA | GPIO8 | I2C SDA，GM009605V4（SSD1306 128×64，地址 0x3C） |
| OLED SCK（SCL） | GPIO9 | I2C SCL，400 kHz |
| 电源 | 3V3 / 5V | 按模块要求供电 |
| 地 | GND | 必须共地 |

> 音频模块的 TX/RX 需要与 ESP32 **交叉连接**。
>
> 扫码枪只需将 **TX 接 GPIO18**（并共地）；本项目只接收扫码数据，不向扫码枪发送指令。
>
> 若扫码枪的结束符不是 CR/LF，程序会在串口空闲 100 ms 后把已收到的内容作为一帧输出。
>
> RGB 引脚可通过 [main/main.c](main/main.c) 中的 `RGB_LED_GPIO` 修改。v1.0 为 `48`，v1.1 为 `38`。

## 按键行为

### 播放按键（GPIO4）

| 当前状态 | 短按 | 长按 ≥ 0.8 s |
| --- | --- | --- |
| 播放中 | 暂停（`AA`） | 下一首（`AC`） |
| 暂停中 | 继续播放（`AA`） | 下一首（`AC`） |
| 停止 | 播放第 1 首（`A0 00 01`） | 下一首（`AC`） |

长按在按住达到阈值时立即触发一次，松开不会再触发短按。

### 音量按键（GPIO5）

| 操作 | 行为 |
| --- | --- |
| 短按 | 音量减 1 级（`AE`），最低 0 级不再变化 |
| 长按 ≥ 0.8 s | 音量加 1 级；按住期间每 200 ms 再加 1 级，最高 31 级 |

音量由音频模块掉电记忆，上电时通过 `C1` 查询与模块同步，调节时发送 `AE`。

## 扫码枪

扫码枪接 UART1（RX = GPIO18，115200 8N1）。**每次扫码只输出一条日志**，包含扫码序号、字节数、条码文本（不可打印字符显示为 `.`）和十六进制：

```
I (12345) scanner: scan #1 (13 bytes): 6901234567890 | 36 39 30 31 32 33 34 35 36 37 38 39 30
```

- 一帧以 `\r` 或 `\n` 结束；
- 若 100 ms 内没有新数据，已收到的内容也会作为一帧输出（兼容不带结束符的扫码枪）；
- 单帧超过 256 字节会截断并给出 `truncated` 告警；
- 十六进制超过 64 字节时只显示前 64 字节，以 `...` 结尾；
- 分帧后会交给终端模块校验：只有以 `pmt_` 开头、不超过 128 字节且未被截断的内容才会上报服务端。

## 服务端对接

设备实现了扫码上报和心跳两个接口，协议细节见 [终端接口对接文档](../../docs/esp32-integration.md)。

### 配置

配网页面在 WiFi 下方提供两项配置，保存到 NVS 命名空间 `terminal_cfg`：

| 配置 | 说明 |
| --- | --- |
| 服务端地址 | 例如 `https://canteen.example.com`，不含 `/api/v1/...`；可带路径前缀，末尾斜杠会自动去掉 |
| 终端 key | 后台“终端与扫码事件”中创建终端时获得，形如 `trm_...` |

- 终端 key 保存在 NVS，不会回显到网页，也不会输出到日志。
- 已配置时再次配网可将 key 留空保持不变；首次配置两项都必填。
- 扫码管理码或长按 BOOT 重新配网只清除 WiFi 凭证，终端配置保留。

### 扫码上报

扫码枪读到以 `pmt_` 开头的完整就餐码后：

```http
POST {服务端地址}/api/v1/terminal/scan
Authorization: Bearer trm_...
Content-Type: application/json

{"token":"pmt_..."}
```

- 单帧超过 128 字节、被截断、不是 `pmt_` 前缀或含控制字符时整条丢弃，不截断上报。
- 设备先判断 HTTP 状态码，再根据 JSON 的 `status` 处理；HTTP 200 不等于消费成功。
- `SUCCESS`：记录金额和交易编号，绿灯 + 成功提示音；同一 `transaction_id` 或 `replayed` / `duplicate_trigger` 不重复播报。
- `FAILED`：记录 `message`，红灯 + 失败提示音。
- `PENDING`：记录 `pending_id` 和 `expires_at`，黄灯 + 待确认提示音，立即查询一次 `GET /api/v1/terminal/pending/{pending_id}`，之后约每 400 ms 复查；员工在手机确认后按最终 `SUCCESS` / `FAILED` 再播报一次。持续 10 分钟仍无最终结果时停止查询，并在日志中提示查看手机。
- 断网、超时、HTTP 非 200、JSON 无法解析：红灯快闪 + “结果未确认”提示音；不显示“未扣款”，不自动重发或离线补扣。

### 心跳

联网后立即发送一次，此后每 10 秒：

```http
POST {服务端地址}/api/v1/terminal/heartbeat
Authorization: Bearer trm_...
Content-Type: application/json

{"scanner_status":"READY","voice_status":"READY"}
```

`voice_status` 在音频模块从未应答时为 `UNAVAILABLE`。心跳成功只代表设备在线，不代表任何消费成功。

心跳响应中的 `meal_periods` 是后台当前餐次配置（`code`、`name`、`start_time`、`end_time`、`enabled`，不含餐费价格）。设备每次心跳成功后立即用它整体替换本地就餐时段，因此管理员在后台“餐次配置”中修改时间或暂停/开启供应后，约 10 秒内生效，无需重启设备或重新烧录固件。响应缺少该字段（旧版服务端）或格式无效时保留当前配置。

### HTTPS 与超时

- 支持 `http://` 和 `https://`；HTTPS 使用 ESP-IDF 内置 CA 证书包校验证书链和域名，应填写与证书 CN/SAN 一致的主机名，不要用 IP。
- 扫码与心跳共用一个持久 HTTP(S) 长连接（由每 10 秒心跳保活），待确认查询使用独立的持久长连接；首次请求完成 TLS 握手后复用同一连接，不再每次请求重新握手。长连接失效时自动重建：心跳和待确认查询等幂等请求会重试一次，扫码 POST 不自动重试。WiFi 关闭省电模式（`WIFI_PS_NONE`）以降低首包延迟。
- 当前配置未开启 `CONFIG_MBEDTLS_HAVE_TIME_DATE`，ESP-IDF 默认不校验证书有效期。
- 扫码请求超时 10 秒，心跳超时 10 秒，待确认查询超时 8 秒；扫码请求不自动重试。

### 就餐时段

设备联网后通过 SNTP 校准时间（默认 `ntp.aliyun.com`，UDP 123），按固定 **UTC+8** 计算当前时间。当前生效时段以服务端后台“餐次配置”为准，通过心跳响应 `meal_periods` 实时同步（支持分钟精度，且可单独暂停某个餐次）；只有 `enabled=true` 的时段允许扫码，全部餐次暂停时本地拦截并提示「食堂当前未开放供餐」。

尚未成功同步服务端配置时（刚上电、从未收到 `meal_periods`，或离线），设备使用固件默认时段：

| 餐次 | 默认时段 |
| --- | --- |
| 早餐 | 06:00–09:00 |
| 午餐 | 11:00–14:00 |
| 晚餐 | 17:00–20:00 |

- 时段为左闭右开（含开始时刻、不含结束时刻，例如 09:00 整已不算早餐）。
- 固件默认时段和 SNTP 服务器可在 `idf.py menuconfig` → `Canteen Terminal` 中用 `CANTEEN_MEAL_*`、`CANTEEN_SNTP_SERVER` 配置；联网同步成功后以服务端配置为准。
- 非就餐时段或全部餐次暂停时扫码：设备**本地拦截，不上报服务端**，OLED 显示「未到就餐时间」和当前供餐时段（全部暂停时显示「食堂当前未开放供餐」），黄灯常亮 2 秒，播放曲目 5（`assets/voice/0005.mp3`，内容「未到就餐时间」）。
- 尚未完成校时（刚上电还没同步成功、或网络无法访问 NTP 服务器）时不拦截，按原流程上报，由服务端判断；日志会打印 `meal_time` 和 `SNTP synced` 便于排查。
- 若现场网络不能访问公网 SNTP，请把 `CANTEEN_SNTP_SERVER` 改成内网可访问的 NTP 服务器，否则时段判断不会生效。
- 同步成功或配置变化时日志会打印 `meal_time: meal schedule updated from server: ...`，可用于核实设备已收到最新时段。

### 语音提示音

在 `idf.py menuconfig` → `Canteen Terminal` 中配置六个曲目编号（0 表示不播报，默认值见下表）：

| 配置项 | 触发条件 | 默认曲目号 |
| --- | --- | --- |
| `CANTEEN_VOICE_TRACK_SUCCESS` | 服务端返回 `SUCCESS` | 2 |
| `CANTEEN_VOICE_TRACK_FAILED` | 服务端返回 `FAILED` 且 `code=INSUFFICIENT_FUNDS`（或 `message` 含“余额不足”） | 4 |
| `CANTEEN_VOICE_TRACK_FAILED_OTHER` | 服务端返回 `FAILED` 但非余额不足（无效就餐码、就餐码过期、无可用餐次等） | 3 |
| `CANTEEN_VOICE_TRACK_PENDING` | 服务端返回 `PENDING` | 1 |
| `CANTEEN_VOICE_TRACK_UNCONFIRMED` | 断网、超时、HTTP 异常或响应无法解析 | 3 |
| `CANTEEN_VOICE_TRACK_NOT_MEAL_TIME` | 非就餐时段或全部餐次暂停时扫码（本地拦截，不上报） | 5 |

曲目编号必须与音频模块存储介质中的文件编号一致，否则模块不会发声。

提示音通过音频模块按曲目号播放，会打断当前播放内容。曲目需提前存放在音频模块的存储介质中；仓库中的语音素材位于 `assets/voice/`（`0001.mp3`–`0005.mp3`）。

## WiFi 配网

### 首次配网

1. 上电后若 NVS 中没有 WiFi 凭证（或启动时连接路由器失败），设备开启开放热点 **ESP32-Config**（无密码）。
2. 手机连接该热点。iOS / Android 通常会自动弹出配网页；若没有弹出，请用浏览器打开 <http://192.168.4.1>。
3. 点击「扫描」选择周边 WiFi，或手动输入 SSID；输入密码（开放网络留空），再填写服务端地址和终端 key（已配置时可留空保持不变），点击「保存并连接」。
4. 设备先保存终端配置，再尝试连接路由器，最长等待 25 秒：
   - **成功**：页面提示连接成功，2 秒后自动关闭配网热点，设备以 STA 模式运行；
   - **失败**：页面显示具体原因（找不到 AP、密码错误、连接超时等），热点保持开启，可直接重试；终端配置已保存，不会丢失。

### 行为说明

- 仅支持 **2.4 GHz** WiFi；输入 5 GHz SSID 会提示找不到 AP。
- 凭证保存在 NVS 命名空间 `wifi_cfg`（键 `ssid` / `pass`），**只有连接成功后**才写入。
- 终端配置保存在 NVS 命名空间 `terminal_cfg`（键 `url` / `key`），提交表单时即写入，与 WiFi 是否连接成功无关。
- 已保存凭证时上电先尝试连接（全信道扫描并按信号强度选最强 AP）；25 秒内失败则自动开启配网热点（旧凭证保留在表单中预填），配网期间每 15 秒后台重试已保存 WiFi，连上后自动关闭热点进入正常运行。
- 连接期间使用 APSTA 模式，手机可以保持在配网热点上等待结果；成功后关闭热点。
- 运行中掉线按 2 s → 4 s → 8 s → 15 s 退避自动重连，联网成功后重置退避；断开日志包含原因码与 RSSI。
- 配网热点运行期间通过 DNS 劫持 + HTTP 302 实现强制门户，任意域名都会跳转到配置页。
- 手机后台应用（微信 `mmtls`、各类上报 SDK 等）经 DNS 劫持发起的 GET 会跳转到配置页，其它 HTTP 方法返回 204；非 HTTP 数据（如 TLS 握手）会得到 400。配网期间 `httpd` 的 405/400 客户端告警被抑制，串口不会刷屏。

### 弱信号优化与诊断

- 启动后关闭 WiFi 省电（`WIFI_PS_NONE`）、最大发射功率设为 20 dBm、固定 20 MHz 带宽、国家码 `CN`；设备常供电，功耗增加可接受。
- 连接/重连使用全信道扫描并按 RSSI 选择最强 AP（`WIFI_ALL_CHANNEL_SCAN` + `WIFI_CONNECT_AP_BY_SIGNAL`）。
- HTTP/TLS 长连接复用：心跳与扫码共用一个由每 10 秒心跳保持的连接（互斥串行），待确认查询使用独立连接；心跳、待确认查询等幂等请求在长连接失效时自动重建并重试一次，扫码 POST 不自动重试。心跳超时 10 秒，待确认查询超时 8 秒。
- 串口诊断日志：
  - 启动：`wifi_prov: WiFi tuned: power save disabled, max tx power 20 dBm, HT20, country CN`、`wifi_prov: WiFi tx power limit: ...`
  - 连接：`wifi_prov: STA link: ssid="..." bssid=... channel=... rssi=... dBm`
  - 周期（每 60 秒）：`wifi_prov: WiFi link: ...`；RSSI ≤ -80 dBm 时输出 `wifi_prov: WiFi link weak: ...`
  - 断开：`wifi_prov: STA disconnected (reason ..., rssi ... dBm, state ...)`
  - HTTP 失败/恢复：`terminal: heartbeat failed: ... after N ms`、`heartbeat recovered in N ms`、`scan result unconfirmed: request failed (...) after N ms`
- **全金属外壳**对 2.4GHz 屏蔽很强，软件只能缓解；若日志中壳内 RSSI 持续低于约 -80 dBm，建议换用带 IPEX 座的 WROOM-1U 模块加外置 2.4GHz 天线，或在金属壳正对板载 PCB 天线位置开非金属天线窗，并让天线远离金属件、音频模块和喇叭磁铁。

### 重新配网

外壳封装后按键不可及，推荐用扫码枪扫**管理码**：

- 管理码内容为 `wifi_reset`（二维码见 [assets/qr/wifi_reset.png](assets/qr/wifi_reset.png)，矢量版 [assets/qr/wifi_reset.svg](assets/qr/wifi_reset.svg)；可打印成贴纸，扫码枪需能识读二维码）。
- 设备收到后日志提示清除 WiFi 凭证并自动重启，进入配网热点（与首次配网相同）；终端配置（服务端地址 / key）保留，配网页面上服务端地址会预填、终端 key 留空保持不变。
- 管理码不会上报服务端；只做完全匹配，普通就餐码和其它扫码内容不受影响。

开发板调试时也可长按 **BOOT** 键 3 秒：串口日志会提示清除 WiFi 凭证；**松开 BOOT 后**设备自动重启并进入配网模式（等待松开是为了避免触发下载模式）。

> BOOT 是 ESP32-S3 的下载模式 strapping 引脚：**上电/复位瞬间按住会进入串口下载模式，应用不会启动**。请在上电完成后再长按。

### 状态灯

| 颜色 | 含义 |
| --- | --- |
| 蓝色慢闪 | 配网热点运行中 |
| 黄色常亮 | 正在连接路由器 |
| 绿色亮 1.5 s 后熄灭 | 连接成功 |
| 橙色慢闪 | 联网后掉线，正在重连 |
| 红色快闪 | 初始化失败或正在清除配置 |

扫码结果会临时覆盖状态灯，显示完自动恢复上面的 WiFi 状态：

| 颜色 | 含义 |
| --- | --- |
| 绿色常亮 1.5 s | 消费成功 |
| 红色常亮 1.5 s | 消费失败，或扫码内容不是有效就餐码 |
| 黄色慢闪 2 s | 需要员工在手机确认再次消费 |
| 红色快闪 1.5 s | 结果未确认（断网、超时、HTTP 异常或响应无法解析） |
| 黄色常亮 2 s | 未到就餐时间或全部餐次暂停（本地拦截，未上报服务端） |

## 软件架构

| 文件 | 职责 |
| --- | --- |
| [main/main.c](main/main.c) | 应用入口、按键/扫码枪/终端/配网初始化、BOOT 复位手势 |
| [main/terminal.c](main/terminal.c) | 扫码队列、就餐时段本地拦截、`/scan`、`/heartbeat`（含 `meal_periods` 时段同步）与 `/pending/{id}` HTTP 客户端、待确认轮询、结果解析、状态灯/语音反馈 |
| [main/meal_time.c](main/meal_time.c) | SNTP 校时、运行时就餐时段（Kconfig 默认值 + 心跳同步的服务端配置）与本地判断（UTC+8） |
| [main/meal_time.h](main/meal_time.h) | 就餐时段接口 |
| [main/terminal.h](main/terminal.h) | 终端客户端接口 |
| [main/terminal_config.c](main/terminal_config.c) | 服务端地址与终端 key 的 NVS 读写、校验和内存缓存 |
| [main/terminal_config.h](main/terminal_config.h) | 终端配置接口 |
| [main/Kconfig.projbuild](main/Kconfig.projbuild) | 语音提示音曲目编号、默认就餐时段与 SNTP 服务器配置 |
| [main/player.c](main/player.c) | UART0 初始化、协议组帧/校验、回包解析、播放状态与音量控制 |
| [main/player.h](main/player.h) | 播放器接口 |
| [main/button.c](main/button.c) | 多实例按键轮询、消抖、短按/长按/连发识别 |
| [main/button.h](main/button.h) | 按键接口 |
| [main/scanner.c](main/scanner.c) | UART1 扫码枪接收、分帧、日志输出与分帧回调 |
| [main/scanner.h](main/scanner.h) | 扫码枪接口 |
| [main/wifi_prov.c](main/wifi_prov.c) | WiFi 初始化、弱信号参数与链路诊断、STA 连接/退避重连、配网期间后台重试、SoftAP 配网、HTTP 服务、强制门户 DNS、NVS 凭证 |
| [main/wifi_prov.h](main/wifi_prov.h) | 配网接口 |
| [main/prov_web.h](main/prov_web.h) | 内嵌配网页、成功页、错误页 HTML |
| [main/status_led.c](main/status_led.c) | RGB 自检、状态灯任务与扫码结果覆盖层 |
| [main/status_led.h](main/status_led.h) | 状态灯接口与颜色定义 |
| [main/idf_component.yml](main/idf_component.yml) | 组件依赖（`espressif/led_strip`、`espressif/cjson`） |
| [docs/audio-player.md](docs/audio-player.md) | 串口音频模块协议参考 |

## 环境要求

- ESP-IDF **v6.1**
- 目标芯片：**esp32s3**
- Python 依赖由 ESP-IDF 环境提供；`led_strip` 和 `cjson` 组件由组件管理器自动下载

## 构建与烧录

```bash
# 若尚未设置目标芯片
idf.py set-target esp32s3

idf.py build

# 通过板载 USB 原生口（USB Serial/JTAG）烧录并查看日志
idf.py -p COM8 flash monitor
```

说明：

- 端口号按实际设备修改；本项目日志控制台已配置为 **USB Serial/JTAG**（`CONFIG_ESP_CONSOLE_USB_SERIAL_JTAG=y`），因此建议使用板子的 USB 原生口。
- 不要使用 UART 口查看日志：UART0 已用于连接音频模块，UART1 已用于扫码枪。扫码数据和系统日志都从 USB Serial/JTAG 输出。
- 首次构建需要联网下载 `espressif/led_strip` 和 `espressif/cjson` 组件。
- 首次生成 `sdkconfig` 时会应用 [sdkconfig.defaults](sdkconfig.defaults)，把应用分区切到 1500 KB（`Single factory app (large)`），以容纳 WiFi/HTTP 功能。

### 日志口说明（DevKitC-1 有两个 USB 口）

| 板子上的口 | 对应 | 能看到什么 |
| --- | --- | --- |
| `UART` | 板载 USB-UART 桥（如 COM9） | ROM 启动信息；UART0 上的音频协议二进制（以 `~` / `0x7E` 开头） |
| `USB` | ESP32-S3 原生 USB Serial/JTAG | 应用的 `I (...) player`、`I (...) scanner` 等日志 |

- 若只能看到 `ESP-ROM:...` 和 `~` 开头的二进制，说明连到了 `UART` 口；查看扫码日志需要把数据线接到 `USB` 口。
- UART 口上出现以 `~` 开头的乱码是正常的协议帧，不是程序故障。

## 目录结构

```
.
├── CMakeLists.txt
├── main/
│   ├── CMakeLists.txt
│   ├── Kconfig.projbuild
│   ├── idf_component.yml
│   ├── main.c
│   ├── terminal.c / terminal.h
│   ├── terminal_config.c / terminal_config.h
│   ├── meal_time.c / meal_time.h
│   ├── player.c / player.h
│   ├── button.c / button.h
│   ├── scanner.c / scanner.h
│   ├── wifi_prov.c / wifi_prov.h
│   ├── prov_web.h
│   └── status_led.c / status_led.h
├── assets/
│   ├── qr/
│   └── voice/
├── docs/
│   ├── audio-player.md
│   └── user-guide.md
├── tools/
│   └── gen_font.py
├── sdkconfig.defaults
└── README.md
```

## 已知说明

- 播放器在**停止状态**下发送 `AA`（暂停/继续）无效，本项目会改为发送 `A0 00 01` 播放第 1 首。
- 音频模块的播放模式（`AF`）掉电不记忆，上电恢复为单曲不循环。
- 音量（`AE`）由音频模块掉电记忆；若模块无应答，程序按默认 15 级处理。
- 扫码枪只接 RX（GPIO18）；若实际接线使用其他引脚，修改 [main/main.c](main/main.c) 中的 `SCANNER_RX_GPIO`。
- 配网热点为**开放网络**（无密码），仅在未配置或连接失败时开启，配网完成后自动关闭。
- 配网和联网使用 WiFi 射频，与 UART0/UART1、RGB LED 无引脚冲突；WiFi 发射瞬间电流较大，USB 供电较弱时建议增加储能电容。
- 若设备已经联网但需要更换 WiFi，用扫码枪扫管理码 `wifi_reset`（或长按 **BOOT** 3 秒）清除凭证并重启，无需拆机或重新烧录；终端配置（服务端地址/key）保留，可在配网页面修改。
- 若更换开发板版本，需要确认 RGB LED 引脚（v1.0 = GPIO48，v1.1 = GPIO38）。
- `PENDING` 时按 `pending_id` 每 2 秒查询 `/pending/{id}`，最多跟踪 4 条、持续 10 分钟；启动后的 `/pending/recent` 恢复查询未实现。
- 扫码请求超时可能发生在服务端扣款之后，设备只提示“结果未确认”，不会自动重发或离线补扣。
- 语音提示音会打断当前播放内容；曲目号默认 2/4/3/1/3/5，设为 0 即关闭播报，需保证编号与音频模块内的文件一致（`assets/voice/0005.mp3` 为“未到就餐时间”）。
- 设备没有电池 RTC，每次上电需联网后由 SNTP 校时；校时完成前扫码不做就餐时段拦截（按原流程上报）。SNTP 服务器不可达时同样不拦截。
- 就餐时段由心跳响应 `meal_periods` 同步后台“餐次配置”，后台修改后约 10 秒内生效；尚未同步成功前使用 Kconfig 默认时段，离线时保留最后一次同步到的配置。
- HTTPS 校验证书链和域名，但当前未开启 `CONFIG_MBEDTLS_HAVE_TIME_DATE`，不校验证书有效期。
- 串口日志会打印完整扫码内容（含就餐码），终端 key 不会出现在日志中。

## 相关文档

- [食堂终端使用说明](docs/user-guide.md)
- [终端接口对接文档](../../docs/esp32-integration.md)
- [串口音频模块协议参考](docs/audio-player.md)
- [ESP32-S3-DevKitC-1 用户指南](https://docs.espressif.com/projects/esp-dev-kits/zh_CN/latest/esp32s3/esp32-s3-devkitc-1/user_guide_v1.1.html)
