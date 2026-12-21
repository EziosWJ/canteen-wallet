# 更新日志

## 未发布

### 新增

- 新增就餐时段判断：联网后 SNTP 校时（UTC+8），默认早餐 06:00–09:00、午餐 11:00–14:00、晚餐 17:00–20:00；时段外扫码本地拦截，不上报服务端，OLED 显示「未到就餐时间」、黄灯常亮，播放曲目 5「未到就餐时间」（`assets/voice/0005.mp3`）
- 就餐时段改为实时同步服务端后台“餐次配置”：心跳响应新增 `meal_periods`，设备每次心跳后立即更新本地时段（支持分钟精度与暂停供应，后台修改后约 10 秒内生效，无需重新烧录）；全部餐次暂停时提示「食堂当前未开放供餐」；尚未同步到服务端配置时仍使用 Kconfig 默认时段
- 新增 `CANTEEN_MEAL_*` 时段、`CANTEEN_SNTP_SERVER`、`CANTEEN_VOICE_TRACK_NOT_MEAL_TIME` 配置项
- 新增扫码管理码 `wifi_reset`：扫码枪扫此码清除 WiFi 凭证并重启进入配网模式，终端配置保留，便于外壳封装后重新配网
- 新增 I2C OLED（GM009605V4 / SSD1306 128×64）驱动与显示任务，SDA = GPIO8、SCL = GPIO9
- 常规页面显示 WiFi 连接状态、信号格、扫码枪通信状态、音频模块通信状态
- 扫码后显示「已扫码 / 正在上报」，随后整屏回显服务端返回结果：金额、员工、餐次、流水号、提示信息，5 秒后回到常规页面
- 待确认结果拿到最终状态后自动刷新屏幕提示
- GB2312 一级汉字 16×16 点阵与 8×16 ASCII 点阵字库
- 字库生成脚本 `tools/gen_font.py`

### 修复

- 服务端返回 `FAILED` 时不再一律播报“余额不足”：仅 `code=INSUFFICIENT_FUNDS`（或 `message` 含“余额不足”）播报曲目 4，其它失败原因（如 `TOKEN_INVALID` 无效就餐码）播报通用失败曲目 `CANTEEN_VOICE_TRACK_FAILED_OTHER`（默认 3，“操作失败”）

### 接口

- `wifi_prov_get_state()`、`wifi_prov_get_rssi()`、`wifi_prov_get_ssid()`
- `scanner_get_stats()`
- `player_get_last_reply_us()`
- `terminal_get_snapshot()`

### 配置

- 新增 `CANTEEN_DISPLAY_*` Kconfig 选项：屏开关、I2C 引脚、地址、行数、对比度、结果页停留时间、滚动间隔

### 说明

- 屏幕属于可选外设，初始化失败只记录日志，不影响扫码、联网和语音
- 字库覆盖 GB2312 一级汉字；生僻字（二级汉字）显示为空心方框，可扩展 `tools/gen_font.py` 的区段后重新生成
